const logger = require("../../utils/logger");
const emitSocketError = require("../../utils/socketError");
const ConsultationSession = require("../../models/ConsultationSession");
const userService = require("../../services/session/userService");
const Enums = require("../../utils/constants");
const {
  createChatSession,
  activatePostFreePhase,
  releasePromotionalEligibility,
  reconcilePromotionalUsage,
  resolvePromotionForUser,
  claimPromotionalEligibility,
  projectPaidMinutesAfterFree,
  isRechargeInProgress,
  RECHARGE_RECHECK_MS,
} = require("../../services/session/sessionService");
const {
  createLedgerEntriesForSession,
  finalizeSession,
} = require("../session/ledgerService");
const User = require("../../models/User");
const Wallet = require("../../models/Wallet");
const { isValidationAllowed } = require("../admin/validationSetting");
const sendPushNotification = require("../notification/sendNotification");
const CacheService = require("../../utils/redis/cacheService");
const { rollbackFreeSessionUsage } = require("../admin/session/sessionSetting");
const { autoRejectSession } = require("./autoRejectService");
const { getUserById } = require("../session/userService");
const {
  incrementSessionExtended,
  isSessionExtended,
  getSessionExtendedCount,
  setInSession,
  clearInSession,
  getInSession,
} = require("../../utils/redis/sessionExtend");
const kundliService = require("../../services/kundli/kundliService");
const { name } = require("ejs");

function handleChatRequestEvents(socketManager, socket) {
  const { userId, role } = socket.user;
  logger.info(
    `[SOCKET] chatRequestService initialized for user ${userId} with role ${role}`,
  );
  socket.on("chat_request_send", async ({ astrologerId }, callback) => {
    try {
      const {
        saveUser,
        getUser,
      } = require("../../utils/redis/sessionCacheService");
      const {
        emitAstrologerAvailability,
      } = require("./handleAstrologerEvents");
      logger.info(
        `[SOCKET] chat_request_send initiated by user ${userId} to astrologer ${astrologerId}`,
      );
      if (role === Enums.USER.ROLE.ASTROLOGER) {
        return callback?.({
          success: false,
          message: "Astrologers cannot initiate chat requests.",
        });
      }
      if (!astrologerId || astrologerId === userId) {
        return callback?.({
          success: false,
          message: "Invalid astrologer ID.",
        });
      }
      const busySessionId = await CacheService.isAstrologerBusy(astrologerId);
      console.log(
        `Checked busy status for astrologer ${astrologerId}: ${busySessionId ? "Busy" : "Available"}`,
      );
      if (busySessionId) {
        console.log(
          `Astrologer ${astrologerId} is currently busy with session ${busySessionId}`,
        );
        return callback?.({ success: false, message: "Astrologer is Busy" });
      }
      if (busySessionId) {
        const {
          addUserToBusyWaitList,
        } = require("../../utils/redis/sessionCacheService");
        await addUserToBusyWaitList(astrologerId, userId);

        return callback?.({ success: false, message: "Astrologer is Busy" });
      }
      const allowed = await isValidationAllowed("ischatAllow");
      if (!allowed) {
        return callback?.({
          success: false,
          message: "Chat Feature is Disabled.",
        });
      }
      const session = await createChatSession({
        userId,
        astrologerUserId: astrologerId,
      });
      (async () => {
        try {
          await kundliService.getCompleteKundliByUserId(userId);
          logger.info(`[KUNDLI] Prefetch completed for user ${userId}`);
        } catch (err) {
          logger.error(`[KUNDLI] Prefetch failed for user ${userId}`, err);
        }
      })();
      if (!session.success) {
        logger.error(
          `[SOCKET] chat_request_send failed to create session: ${session.error}`,
        );
        return callback?.({
          success: false,
          message: session.error || "Unable to create chat session.",
        });
      }
      let user = await getUser(userId);
      if (!user) {
        user = await getUserById(userId);
        if (user) {
          await saveUser(userId, user);
        }
      }
      console.log("timestamp in payload ", session.timestamp);
      const payload = {
        from: userId,
        name: user?.name || "Unknown",
        profilePicture: user?.profilePicture || "",
        sessionId: session.session_id,
        chatId: session.chat_id,
        duration: session.duration,
        ratePerMinute: session.rate_per_minute,
        totalAmount: session.total_amount,
        channelId: Enums.SERVICE.TYPE.CHAT,
        message: `New chat request from user ${user?.name}`,
        timestamp: session.timestamp,
      };

      await CacheService.markAstrologerBusy(astrologerId, session.session_id);
      const targetSockets = socketManager.userSockets.get(astrologerId);
      let notifiedVia = "none";
      // if (targetSockets && targetSockets.size > 0) {
      logger.info(
        `[SOCKET] Sending chat request via socket to astrologer ${astrologerId}`,
      );
      socketManager.io
        .to(`user_${astrologerId}`)
        .emit("chat_request_received", payload);
      notifiedVia = "socket";
      // } else {
      (async () => {
        try {
          const pushSent = await sendPushNotification(
            astrologerId,
            "New Chat Request",
            payload.message,
            payload,
            "chat_messages",
            "hindi.mp3",
          );
          logger.info(
            `[SOCKET] Firebase push ${pushSent ? "succeeded" : "failed"} for astrologer ${astrologerId}`,
          );
        } catch (pushErr) {
          logger.error(
            `[SOCKET] Push notification failed for astrologer ${astrologerId}:`,
            pushErr,
          );
        }
      })();
      notifiedVia = "push";
      // }
      emitAstrologerAvailability({
        astrologer_user_id: astrologerId,
        is_busy: true,
      });
      autoRejectSession(session.session_id, astrologerId, socketManager, 30000);
      return callback?.({
        success: true,
        sessionId: session.session_id,
        duration: session.duration,
        notifiedVia,
      });
    } catch (err) {
      logger.error(`[SOCKET] chat_request_send error for user ${userId}:`, err);
      return emitSocketError(
        socket,
        "chat_request_error",
        "Failed to send chat request.",
      );
    }
  });
  socket.on("chat_request_cancel", async ({ sessionId, reason }, callback) => {
    try {
      const {
        getSession,
        clearSession,
      } = require("../../utils/redis/sessionCacheService");
      const {
        emitAstrologerAvailability,
      } = require("./handleAstrologerEvents");

      logger.info(
        `[SOCKET] chat_request_cancel userId=${userId} sessionId=${sessionId}`,
      );

      if (role !== Enums.USER.ROLE.USER) {
        return emitSocketError(
          socket,
          "chat_cancel_error",
          "Only users can cancel chat requests.",
        );
      }

      const session = await getSession(sessionId);
      logger.info(
        `[SOCKET] Session fetched for cancellation: ${JSON.stringify(session)}`,
      );

      if (!session || session.status !== Enums.SERVICE.STATUS.PENDING) {
        return emitSocketError(
          socket,
          "chat_cancel_error",
          "Invalid or expired session.",
        );
      }

      const cancelReason = reason || "User cancelled the chat request";

      // ── Request was still PENDING (never accepted) — no minutes of any
      // kind were consumed, so if it was promotional, release the claim
      // unconditionally. ──
      if (session.is_promotional) {
        await releasePromotionalEligibility(session.user_id);
        logger.info(
          `[SOCKET] Released promo eligibility for userId=${session.user_id} due to user cancellation of sessionId=${sessionId}`,
        );
      }

      // Clear session from cache
      await clearSession(sessionId);

      await CacheService.clearAstrologerBusy(session.astrologer_user_id);

      const targetSockets = socketManager.userSockets.get(
        session.astrologer_user_id,
      );
      let notifiedVia = "none";

      let commununicationMode = "none";
      if (session.mode === Enums.SERVICE.TYPE.CHAT) {
        commununicationMode = "chat";
      } else if (session.mode === Enums.SERVICE.TYPE.CALL) {
        commununicationMode = "call";
      } else if (session.mode === Enums.SERVICE.TYPE.VIDEO) {
        commununicationMode = "video call";
      }

      // Notify astrologer immediately
      // if (targetSockets && targetSockets.size > 0) {
      socketManager.io
        .to(`user_${session.astrologer_user_id}`)
        .emit("chat_request_cancelled", {
          userId,
          sessionId,
          reason: cancelReason,
          timestamp: Date.now(),
          message: `User has cancelled the ${commununicationMode} request.`,
        });
      notifiedVia = "socket";
      // }else {
      (async () => {
        try {
          const pushSent = await sendPushNotification(
            session.astrologer_user_id,
            "Request Cancelled",
            `User has cancelled the ${commununicationMode} request.`,
            { sessionId, reason: cancelReason, channelId: 1008 },
          );
          logger.info(
            `[SOCKET] Firebase push ${pushSent ? "succeeded" : "failed"} for cancellation to astrologer ${session.astrologer_user_id}`,
          );
        } catch (pushErr) {
          logger.error(
            `[SOCKET] Push notification failed for cancellation to astrologer ${session.astrologer_user_id}:`,
            pushErr,
          );
        }
      })();

      notifiedVia = "push";
      // }

      console.log(
        `Notified astrologer ${session.astrologer_user_id} of cancellation via ${notifiedVia}`,
      );

      emitAstrologerAvailability({
        astrologer_user_id: session.astrologer_user_id,
        is_busy: false,
      });

      logger.info(
        `[SOCKET] chat_request_cancelled emitted to user_${session.astrologer_user_id}`,
      );

      // Respond immediately to user
      callback?.({ success: true });

      // Background DB update
      (async () => {
        try {
          await ConsultationSession.findByIdAndUpdate(
            sessionId,
            {
              status: Enums.SERVICE.STATUS.CANCELLED,
              status_reason:
                Enums.SERVICE.STATUS_REASON.CANCELLED.USER_CANCELLED,
              cancellation_reason: cancelReason,
            },
            { new: true },
          );
          logger.info(
            `[SOCKET] Session ${sessionId} updated to CANCELLED in DB.`,
          );
        } catch (err) {
          logger.error(
            `[SOCKET] Failed to update session ${sessionId} in DB:`,
            err,
          );
        }
      })();
    } catch (err) {
      logger.error("[SOCKET] chat_request_cancel error:", err);
      return emitSocketError(
        socket,
        "chat_cancel_error",
        "Internal error during cancellation.",
      );
    }
  });
  socket.on("chat_request_accept", async ({ sessionId }, callback) => {
    try {
      const {
        getSession,
        updateSession,
        clearSession,
        getUser,
        saveUser,
      } = require("../../utils/redis/sessionCacheService");
      const {
        emitAstrologerAvailability,
      } = require("./handleAstrologerEvents");

      if (role !== Enums.USER.ROLE.ASTROLOGER) {
        return emitSocketError(
          socket,
          "chat_accept_error",
          "Only astrologers can accept chat requests.",
        );
      }
      const session = await getSession(sessionId);
      logger.info(
        `[SOCKET] Session fetched for acceptance: ${JSON.stringify(session)}`,
      );
      if (!session || session.status !== Enums.SERVICE.STATUS.PENDING) {
        return emitSocketError(
          socket,
          "chat_accept_error",
          "Invalid or expired session.",
        );
      }
      const now = new Date();
      const billableEnd = new Date(
        now.getTime() + session.duration_minutes * 60000,
      );
      const updatedSession = await ConsultationSession.findByIdAndUpdate(
        sessionId,
        {
          status: Enums.SERVICE.STATUS.ONGOING,
          payment_status: Enums.PAYMENT.STATUS.PENDING,
          start_time: now,
          end_time: billableEnd,
        },
        { new: true },
      );
      // The apps set their countdown once from the duration sent below. For
      // a free session, add the paid minutes the wallet already covers after
      // the free ones (the paid phase still starts at the end of the free
      // minutes, as before); otherwise the app stops at the free minutes.
      // shown_paid_minutes lets an extend during the free minutes tell the
      // app only the minutes it is not already counting.
      const shownPaidMinutes = await projectPaidMinutesAfterFree(updatedSession);
      const shownDuration =
        Number(updatedSession.duration_minutes || 0) + shownPaidMinutes;
      await updateSession(sessionId, {
        ...updatedSession.toObject(),
        ...(shownPaidMinutes > 0 ? { shown_paid_minutes: shownPaidMinutes } : {}),
      });
      await setInSession(sessionId, updatedSession.user_id, true);
      await setInSession(sessionId, updatedSession.astrologer_user_id, true);
      if (updatedSession.is_free) {
        await User.findByIdAndUpdate(updatedSession.user_id, {
          $inc: { freeSessionUsed: 1 },
          $set: { lastFreeSessionUsedAt: new Date() },
        });
      }
      let astrologer = await getUser(updatedSession.astrologer_user_id);
      if (!astrologer) {
        astrologer = await getUserById(updatedSession.astrologer_user_id);
        if (astrologer) {
          await saveUser(updatedSession.astrologer_user_id, astrologer);
        }
      }
      let reqUser = await getUser(updatedSession.user_id);
      if (!reqUser) {
        reqUser = await getUserById(updatedSession.user_id);
        if (reqUser) {
          await saveUser(updatedSession.user_id, reqUser);
        }
      }
      // await CacheService.markAstrologerBusy(userId, sessionId);
      socketManager.setActiveSession(updatedSession.user_id, userId, sessionId);
      const bufferMs = 60000;

      const freeDurationMs =
        Number(updatedSession.freeDuration || 0) * 60 * 1000;

      logger.info(
        `[SOCKET] chat_request_accept → Session ${sessionId} started. Free duration=${updatedSession.freeDuration} min.`,
      );

      const finalizeSessionAfterTimeout = async () => {
        try {
          logger.info(
            `[SOCKET] Session ${sessionId} auto-timeout reached. Finalizing session...`,
          );

          const latestSession =
            await ConsultationSession.findById(sessionId);

          if (!latestSession) {
            logger.warn(
              `[SOCKET] Session ${sessionId} not found during auto-timeout.`,
            );
            return;
          }

          if (
            latestSession.status !==
            Enums.SERVICE.STATUS.ONGOING
          ) {
            logger.info(
              `[SOCKET] Session ${sessionId} is no longer ongoing. Skipping auto-finalize.`,
            );
            return;
          }

          // Customer is paying a recharge: keep the session open (the
          // extend that follows clears this timer). Not billed: the bill
          // uses the session's end time.
          if (
            await isRechargeInProgress(
              latestSession.user_id,
              latestSession.start_time,
            )
          ) {
            logger.info(
              `[SOCKET] Session ${sessionId}: recharge in progress, waiting before auto-finalize.`,
            );
            socketManager.sessionTimeouts.set(sessionId, {
              durationTimeout: setTimeout(
                finalizeSessionAfterTimeout,
                RECHARGE_RECHECK_MS,
              ),
              finalTimeout: null,
            });
            return;
          }

          socketManager.clearActiveSession(
            latestSession.user_id.toString(),
            latestSession.astrologer_user_id.toString(),
          );

          socketManager.sessionTimeouts.delete(sessionId);

          await CacheService.clearAstrologerBusy(
            latestSession.astrologer_user_id,
          );

          await clearSession(sessionId);
          await clearInSession(sessionId);

          const statusReason =
            Enums.SERVICE.STATUS_REASON.COMPLETED.DURATION_EXPIRED;

          if (latestSession.is_promotional) {
            await reconcilePromotionalUsage({
              userId: latestSession.user_id,
              isPromotional: true,
              freeDuration: latestSession.freeDuration || 0,
              elapsedMinutes: latestSession.duration_minutes,
              sessionId,
            });
          }

          const result = await finalizeSession(
            sessionId,
            userId,
            statusReason,
            "Auto-ended by system on duration expiry",
          );

          if (result) {
            socketManager.io
              .to(`user_${result.session.user_id}`)
              .emit("chat_auto_completed", {
                sessionId: result.session._id,
                timestamp: Date.now(),
                message: "Session auto-completed after allotted duration.",
              });

            socketManager.io
              .to(`user_${result.session.astrologer_user_id}`)
              .emit("chat_auto_completed", {
                sessionId: result.session._id,
                timestamp: Date.now(),
                message: "Session auto-completed after allotted duration.",
              });

            logger.info(
              `[SOCKET] Session ${sessionId} successfully auto-ended.`,
            );
          }
        } catch (err) {
          logger.error(
            `[SOCKET] Error while finalizing auto-timeout for session ${sessionId}:`,
            err,
          );
        }
      };

      const schedulePaidPhaseTimers = (activeSession, paidDuration) => {
        const paidDurationMs =
          Number(paidDuration || 0) * 60 * 1000;

        const durationTimeout = setTimeout(() => {
          logger.info(
            `[SOCKET] Session ${sessionId} paid duration completed. Entering ${bufferMs / 1000}s buffer period.`,
          );

          socketManager.io
            .to(`user_${activeSession.user_id}`)
            .emit("session_duration_completed", {
              sessionId,
              timestamp: Date.now(),
              message:
                "Session duration completed. Please wait while we process the session.",
            });

          socketManager.io
            .to(`user_${activeSession.astrologer_user_id}`)
            .emit("session_duration_completed", {
              sessionId,
              timestamp: Date.now(),
              message:
                "Session duration completed. Please wait while we process the session.",
            });
        }, paidDurationMs);

        const finalTimeout = setTimeout(
          finalizeSessionAfterTimeout,
          paidDurationMs + bufferMs,
        );

        socketManager.sessionTimeouts.set(sessionId, {
          durationTimeout,
          finalTimeout,
        });
      };

      const freePhaseTimeout = setTimeout(async () => {
        try {
          const latestSession =
            await ConsultationSession.findById(sessionId);

          if (!latestSession) {
            logger.warn(
              `[SOCKET] Free phase completed but session ${sessionId} was not found.`,
            );
            return;
          }

          if (
            latestSession.status !==
            Enums.SERVICE.STATUS.ONGOING
          ) {
            logger.info(
              `[SOCKET] Free phase completed but session ${sessionId} is no longer ongoing.`,
            );
            return;
          }

          logger.info(
            `[SOCKET] Free phase completed for session ${sessionId}. Checking recharge and promotion.`,
          );

          const phaseResult = await activatePostFreePhase({
            sessionId,
          });

          if (!phaseResult?.success) {
            throw new Error(
              "Unable to activate post-free session phase.",
            );
          }

          const activeSession = phaseResult.session;

          logger.info(
            `[SOCKET] Post-free phase activated for session ${sessionId}. ` +
            `isPromotional=${phaseResult.isPromotional}, ` +
            `paidDuration=${phaseResult.paidDuration}`,
          );

          socketManager.io
            .to(`user_${activeSession.user_id}`)
            .emit("free_session_completed", {
              sessionId,
              timestamp: Date.now(),
              freeDuration: activeSession.freeDuration,
              isPromotional: phaseResult.isPromotional,
              promotionalDuration:
                phaseResult.promotionalDuration || 0,
            });

          socketManager.io
            .to(`user_${activeSession.astrologer_user_id}`)
            .emit("free_session_completed", {
              sessionId,
              timestamp: Date.now(),
              freeDuration: activeSession.freeDuration,
              isPromotional: phaseResult.isPromotional,
              promotionalDuration:
                phaseResult.promotionalDuration || 0,
            });

          schedulePaidPhaseTimers(
            activeSession,
            phaseResult.paidDuration,
          );
        } catch (err) {
          logger.error(
            `[SOCKET] Failed to activate post-free phase for session ${sessionId}:`,
            err,
          );

          // Free minutes are over and the paid phase could not start (e.g.
          // empty wallet). The app now shows its recharge prompt; a
          // recharge extends the session (chat_session_extend clears this
          // timer). Without one, end the session properly — status,
          // cache, astrologer and both apps — at the free minutes (₹0).
          // Chat is locked from now until a recharge (chatService refuses
          // messages): tell the astrologer's app, which stops its timer and
          // shows the notice; a recharge sends chat_session_extended, which
          // resumes it.
          try {
            const lockedSession = await ConsultationSession.findById(sessionId)
              .select("astrologer_user_id")
              .lean();
            if (lockedSession?.astrologer_user_id) {
              socketManager.io
                .to(`user_${lockedSession.astrologer_user_id}`)
                .emit("session_duration_completed", {
                  sessionId,
                  timestamp: Date.now(),
                  message:
                    "Free time is over. Waiting for the user to recharge.",
                });
            }
          } catch (notifyErr) {
            logger.warn(
              `[SOCKET] Could not notify astrologer of free time end for ${sessionId}: ${notifyErr.message}`,
            );
          }

          const RECHARGE_WINDOW_MS = 75 * 1000;
          logger.info(
            `[SOCKET] Session ${sessionId}: waiting ${RECHARGE_WINDOW_MS / 1000}s for a recharge before ending.`,
          );
          const rechargeWindowTimeout = setTimeout(async () => {
            try {
              const latest = await ConsultationSession.findById(sessionId);
              if (
                !latest ||
                latest.status !== Enums.SERVICE.STATUS.ONGOING ||
                Number(latest.duration_minutes) >
                Number(latest.freeDuration || 0) // extended meanwhile
              ) {
                return;
              }
              await finalizeSessionAfterTimeout();
            } catch (finalizeError) {
              logger.error(
                `[SOCKET] Failed to finalize session after post-free phase error:`,
                finalizeError,
              );
            }
          }, RECHARGE_WINDOW_MS);

          socketManager.sessionTimeouts.set(sessionId, {
            durationTimeout: rechargeWindowTimeout,
            finalTimeout: null,
          });
        }
      }, freeDurationMs);

      socketManager.sessionTimeouts.set(sessionId, {
        durationTimeout: freePhaseTimeout,
        finalTimeout: null,
      });
      const chatAcceptedPayload = {
        astrologerId: userId,
        astrologer_id: updatedSession.astrologer_id,
        from: updatedSession.user_id,
        name: reqUser.name,
        profilePicture: reqUser?.profilePicture || "",
        sessionId: updatedSession._id,
        chatId: updatedSession.chat_id,
        duration: shownDuration,
        ratePerMinute: updatedSession.rate_per_minute,
        totalAmount: updatedSession.total_amount,
        startTime: updatedSession.start_time,
        timestamp: Date.now(),
        message: "Your chat request has been accepted.",
      };

      socketManager.io
        .to(`user_${updatedSession.user_id}`)
        .emit("chat_request_accepted", {
          astrologerId: userId,
          astrologer_id: updatedSession.astrologer_id,
          name: session?.astrologer_display_name || astrologer.name,
          profilePicture: astrologer?.profilePicture || "",
          sessionId: updatedSession._id,
          chatId: updatedSession.chat_id,
          duration: shownDuration,
          ratePerMinute: updatedSession.rate_per_minute,
          totalAmount: updatedSession.total_amount,
          startTime: updatedSession.start_time,
          timestamp: Date.now(),
          message: "Your chat request has been accepted.",
        });
      socketManager.io
        .to(`user_${updatedSession.astrologer_user_id}`)
        .emit("chat_request_accepted", {
          astrologerId: userId,
          from: updatedSession.user_id,
          name: reqUser.name,
          profilePicture: reqUser?.profilePicture || "",
          astrologer_id: updatedSession.astrologer_id,
          sessionId: updatedSession._id,
          chatId: updatedSession.chat_id,
          duration: shownDuration,
          ratePerMinute: updatedSession.rate_per_minute,
          totalAmount: updatedSession.total_amount,
          startTime: updatedSession.start_time,
          timestamp: Date.now(),
          message: "Your chat request has been accepted.",
        });
      emitAstrologerAvailability({
        astrologer_user_id: updatedSession.astrologer_user_id,
        is_busy: true,
      });
      callback?.({ success: true, session: chatAcceptedPayload });
    } catch (err) {
      logger.error("[SOCKET] chat_request_accept error:", err);
      return emitSocketError(
        socket,
        "chat_accept_error",
        "Internal error during accept.",
      );
    }
  });
  socket.on("chat_session_extend", async ({ sessionId }, callback) => {
    try {
      const {
        getSession,
        updateSession,
        clearSession,
      } = require("../../utils/redis/sessionCacheService");
      const {
        getAstrologerDetails,
      } = require("../../services/session/astrologerService");
      const {
        applyOffersOnRates,
      } = require("../astrologer/astrologerOfferService");

      logger.info(
        `[SOCKET] chat_session_extend called. sessionId=${sessionId}, userId=${userId}`,
      );

      const session = await getSession(sessionId);

      if (!session) {
        return callback?.({ success: false, message: "Session not found." });
      }

      let userIn = await getInSession(sessionId, session.user_id);
      if (
        !userIn &&
        userId.toString() === session.user_id.toString() &&
        session.status === Enums.SERVICE.STATUS.ONGOING
      ) {
        // The customer's own chat screen is asking (after a recharge), so
        // the phone is connected again even if the rejoin did not mark it
        // (e.g. it reconnected late while paying). Mark it back in the
        // session and stop its disconnect timer instead of refusing.
        await setInSession(sessionId, session.user_id, true);
        const disconnectKey = `${sessionId}_${session.user_id}`;
        const disconnectTimer = socketManager.disconnectTimeouts?.get(disconnectKey);
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          socketManager.disconnectTimeouts.delete(disconnectKey);
        }
        userIn = true;
        logger.info(
          `[SOCKET] chat_session_extend: customer ${userId} back in session ${sessionId}.`,
        );
      }
      if (!userIn) {
        return callback?.({ success: false, message: "User is not in session." });
      }

      if (session.status !== Enums.SERVICE.STATUS.ONGOING) {
        return callback?.({ success: false, message: "Session is not active." });
      }

      const now = new Date();

      if (
        session.last_extended_at &&
        now - new Date(session.last_extended_at) < 5000
      ) {
        return callback?.({
          success: false,
          message: "Please wait before trying to extend again.",
        });
      }

      const wallet = await Wallet.findOne({ user_id: session.user_id });
      if (!wallet) {
        return callback?.({ success: false, message: "Wallet not found." });
      }

      const oldRatePerMin = session.rate_per_minute;     // BLENDED rate so far
      const oldCommissionPct = session.commission_pct;   // BLENDED commission so far
      const wasPromotional = !!session.is_promotional;

      const previousTotalDuration = session.duration_minutes; // total minutes GRANTED so far (free + wallet)
      const freeDuration = session.freeDuration ?? 0;

      // Already-granted WALLET (paid) minutes so far — excludes free minutes.
      const alreadyGrantedWalletMinutes = Math.max(
        0,
        previousTotalDuration - freeDuration,
      );

      // ───────────────────────────────────────────────────────────
      // FIX: If this session was created as promotional AND no paid
      // (wallet) minute has actually been billed yet (user has only
      // consumed free minutes so far), the promo hasn't been "used" for
      // billing purposes. In that case, keep extending at the ORIGINAL
      // promotional rate/commission instead of re-resolving via
      // getAstrologerDetails/applyOffersOnRates — which can incorrectly
      // resolve to the astrologer's normal (non-promo) rate once the
      // offer is considered consumed at session creation.
      //
      // Once at least 1 paid minute has been billed under this session,
      // we fall back to the original behavior of resolving the live
      // rate (normal/offer) for the extension.
      // ───────────────────────────────────────────────────────────
      let newRatePerMin;
      let newCommissionPct;

      if (wasPromotional && alreadyGrantedWalletMinutes === 0) {
        newRatePerMin = Number(oldRatePerMin);
        newCommissionPct = Number(oldCommissionPct);

        logger.info(
          `[EXTEND] Session ${sessionId} is promotional and no paid minutes have ` +
          `been billed yet (only free minutes consumed). Using original promotional ` +
          `rate ₹${newRatePerMin}/min (commission ${newCommissionPct}%) for this extension ` +
          `instead of re-resolving the live rate.`,
        );
      } else {
        const astrologerDetails = await getAstrologerDetails(
          session.astrologer_user_id,
          { service_type: session.mode },
        );

        if (!astrologerDetails?.serviceRate?.rate) {
          return callback?.({
            success: false,
            message: "Unable to resolve rate for extension.",
          });
        }

        const [pricing] = await applyOffersOnRates(
          astrologerDetails.astrologer._id,
          [astrologerDetails.serviceRate],
        );

        if (!pricing || isNaN(pricing.final_rate) || pricing.final_rate <= 0) {
          return callback?.({
            success: false,
            message: "Unable to resolve rate for extension.",
          });
        }

        newRatePerMin = Number(pricing.final_rate); // rate for FUTURE (new) minutes
        newCommissionPct = Number(astrologerDetails.serviceRate.commission_pct);

        if (wasPromotional) {
          logger.info(
            `[EXTEND] Session ${sessionId} was promotional at creation ` +
            `(blended-so-far rate ₹${oldRatePerMin}, commission ${oldCommissionPct}%), ` +
            `but ${alreadyGrantedWalletMinutes} paid minute(s) already billed. ` +
            `New minutes billed at live rate ₹${newRatePerMin}/min, commission ${newCommissionPct}%. ` +
            `Rate/commission fields will be re-blended (weighted average), not overwritten.`,
          );
        }
      }

      // Promotional session extended after its promo minutes: keep the promo
      // minutes at the promo rate and bill the new minutes at the
      // astrologer's rate, instead of averaging both into one rate.
      // First extension: rate_per_minute still holds the promo rate.
      // Later ones: promotional_rate holds it and rate_per_minute holds the
      // astrologer's rate for the minutes after the promo.
      const splitPromo =
        wasPromotional &&
        alreadyGrantedWalletMinutes > 0 &&
        Number(session.promotionalDuration || 0) > 0;
      const promoAlreadySplit =
        splitPromo &&
        session.promotional_rate !== null &&
        session.promotional_rate !== undefined;
      const promoMinutes = splitPromo
        ? Math.min(
          Number(session.promotionalDuration || 0),
          alreadyGrantedWalletMinutes,
        )
        : 0;
      const promoRate = promoAlreadySplit
        ? Number(session.promotional_rate)
        : Number(oldRatePerMin);
      const promoCommissionPct = promoAlreadySplit
        ? Number(session.promotional_commission_pct)
        : Number(oldCommissionPct);
      const normalMinutesSoFar = promoAlreadySplit
        ? Math.max(0, alreadyGrantedWalletMinutes - promoMinutes)
        : 0;

      const walletMoneyAlreadyCommitted = splitPromo
        ? promoMinutes * promoRate + normalMinutesSoFar * oldRatePerMin
        : alreadyGrantedWalletMinutes * oldRatePerMin;

      const walletBalance = wallet.balance;
      const remainingWalletBalance = Math.max(
        0,
        walletBalance - walletMoneyAlreadyCommitted,
      );

      // New user recharging after (or during) the free minutes, before any
      // paid minute: the first minutes are the promotional ones (e.g. 5 min
      // at ₹2, once per user), the rest of the wallet goes at the
      // astrologer's rate.
      let freePromo = null;
      let freePromoMinutes = 0;
      if (
        !wasPromotional &&
        freeDuration > 0 &&
        alreadyGrantedWalletMinutes === 0
      ) {
        const offer = await resolvePromotionForUser(
          session.user_id,
          session.astrologer_id,
          session.mode,
        );
        if (offer) {
          const fundedPromoMinutes = Math.min(
            offer.minutes,
            Math.floor(remainingWalletBalance / offer.rate),
          );
          if (
            fundedPromoMinutes > 0 &&
            (await claimPromotionalEligibility(session.user_id))
          ) {
            freePromo = offer;
            freePromoMinutes = fundedPromoMinutes;
          }
        }
      }
      const freePromoCost = freePromo ? freePromoMinutes * freePromo.rate : 0;

      // Promo minutes cut short by a low wallet (e.g. ₹3 left when the free
      // minutes ended → only 1 minute at ₹2): the recharge first adds the
      // missing promo minutes, up to the promotion's configured minutes,
      // then the rest at the astrologer's rate. Only while no minute at the
      // astrologer's rate has been granted yet.
      let promoTopUpMinutes = 0;
      if (
        promoAlreadySplit &&
        normalMinutesSoFar === 0 &&
        alreadyGrantedWalletMinutes === promoMinutes &&
        promoRate > 0 &&
        session.promotion_id
      ) {
        const Promotion = require("../../models/AstrologerPromotion");
        const promotion = await Promotion.findById(session.promotion_id).lean();
        const promoService = promotion?.services?.find(
          (s) => Number(s.service_type) === Number(session.mode),
        );
        const missingPromoMinutes =
          Number(promoService?.promotional_minutes || 0) - promoMinutes;
        if (missingPromoMinutes > 0) {
          promoTopUpMinutes = Math.min(
            missingPromoMinutes,
            Math.floor(remainingWalletBalance / promoRate),
          );
        }
        if (promoTopUpMinutes > 0) {
          logger.info(
            `[EXTEND PROMO TOP-UP] sessionId=${sessionId} promo minutes ${promoMinutes} → ` +
            `${promoMinutes + promoTopUpMinutes} x ₹${promoRate}`,
          );
        }
      }
      const promoTopUpCost = promoTopUpMinutes * promoRate;

      const additionalWalletMinutes =
        freePromoMinutes +
        promoTopUpMinutes +
        Math.floor(
          Math.max(0, remainingWalletBalance - freePromoCost - promoTopUpCost) /
          newRatePerMin,
        );

      if (freePromo) {
        logger.info(
          `[EXTEND PROMO START] sessionId=${sessionId} promoMinutes=${freePromoMinutes} x ₹${freePromo.rate} + ` +
          `normalMinutes=${additionalWalletMinutes - freePromoMinutes} x ₹${newRatePerMin}`,
        );
      }

      const totalNewMinutes = previousTotalDuration + additionalWalletMinutes;

      logger.info(
        `[EXTEND FIX] walletBalance=${walletBalance} previousTotalDuration=${previousTotalDuration} ` +
        `freeDuration=${freeDuration} alreadyGrantedWalletMinutes=${alreadyGrantedWalletMinutes} ` +
        `oldRatePerMin=${oldRatePerMin} walletMoneyAlreadyCommitted=${walletMoneyAlreadyCommitted} ` +
        `remainingWalletBalance=${remainingWalletBalance} newRatePerMin=${newRatePerMin} ` +
        `additionalWalletMinutes=${additionalWalletMinutes}`,
      );

      const additionalMinutes = additionalWalletMinutes;

      if (additionalMinutes <= 0) {
        return callback?.({
          success: false,
          message: "Not enough balance to extend session.",
        });
      }

      logger.info(`[EXTEND FIX] totalNewMinutes=${totalNewMinutes}`);
      logger.info(`[EXTEND FIX] additionalMinutes=${additionalMinutes}`);

      // ───────────────────────────────────────────────────────────
      // Existing FIX (unchanged, no schema change): Instead of OVERWRITING
      // rate_per_minute / commission_pct with the new values (which could
      // silently discard a higher promo/old commission), compute a
      // WEIGHTED-AVERAGE (blended) rate and commission across old-granted
      // minutes + new minutes, and store THAT blended value in the existing
      // fields.
      //
      // Because blendedRate × totalPaidMinutes == totalAmount exactly, and
      // blendedCommissionPct is money-weighted, the existing single-field
      // formula in ledgerService (finalAmount = minutes × rate_per_minute,
      // astroShare = finalAmount × commission_pct / 100) will now produce
      // the mathematically correct astrologer share across all segments —
      // without needing any billing_segments array or model change.
      // ───────────────────────────────────────────────────────────
      const oldPaidMinutes = alreadyGrantedWalletMinutes;
      const oldAmount = oldPaidMinutes * oldRatePerMin;
      const oldCommissionMoney = (oldAmount * oldCommissionPct) / 100;

      const newAmount = freePromo
        ? freePromoCost + (additionalMinutes - freePromoMinutes) * newRatePerMin
        : promoTopUpCost +
          (additionalMinutes - promoTopUpMinutes) * newRatePerMin;
      const newCommissionMoney = (newAmount * newCommissionPct) / 100;

      const totalPaidMinutes = oldPaidMinutes + additionalMinutes;
      const totalAmountForPaidMinutes = oldAmount + newAmount;
      const totalCommissionMoney = oldCommissionMoney + newCommissionMoney;

      const blendedRatePerMin =
        totalPaidMinutes > 0
          ? Number((totalAmountForPaidMinutes / totalPaidMinutes).toFixed(4))
          : newRatePerMin;

      const blendedCommissionPct =
        totalAmountForPaidMinutes > 0
          ? Number(
            ((totalCommissionMoney / totalAmountForPaidMinutes) * 100).toFixed(4),
          )
          : newCommissionPct;

      // Promotional split: rate/commission for the minutes after the promo
      // only (normal minutes so far + new ones); promo minutes are kept apart.
      let splitRatePerMin = null;
      let splitCommissionPct = null;
      if (splitPromo) {
        const normalAmountSoFar = normalMinutesSoFar * oldRatePerMin;
        const normalCommissionMoneySoFar =
          (normalAmountSoFar * oldCommissionPct) / 100;
        // Top-up promo minutes stay with the promo minutes.
        const newNormalAmount = newAmount - promoTopUpCost;
        const newNormalCommissionMoney =
          (newNormalAmount * newCommissionPct) / 100;
        const normalMinutes =
          normalMinutesSoFar + additionalMinutes - promoTopUpMinutes;
        const normalAmount = normalAmountSoFar + newNormalAmount;
        splitRatePerMin =
          normalMinutes > 0
            ? Number((normalAmount / normalMinutes).toFixed(4))
            : newRatePerMin;
        splitCommissionPct =
          normalAmount > 0
            ? Number(
              (
                ((normalCommissionMoneySoFar + newNormalCommissionMoney) /
                  normalAmount) *
                100
              ).toFixed(4),
            )
            : newCommissionPct;

        logger.info(
          `[EXTEND PROMO SPLIT] sessionId=${sessionId} promoMinutes=${promoMinutes} promoRate=${promoRate} ` +
          `promoCommissionPct=${promoCommissionPct} normalMinutes=${normalMinutes} ` +
          `normalRatePerMin=${splitRatePerMin} normalCommissionPct=${splitCommissionPct}`,
        );
      }

      logger.info(
        `[EXTEND BLEND] oldPaidMinutes=${oldPaidMinutes} oldAmount=${oldAmount} oldCommissionMoney=${oldCommissionMoney} ` +
        `newAmount=${newAmount} newCommissionMoney=${newCommissionMoney} totalPaidMinutes=${totalPaidMinutes} ` +
        `totalAmountForPaidMinutes=${totalAmountForPaidMinutes} totalCommissionMoney=${totalCommissionMoney} ` +
        `blendedRatePerMin=${blendedRatePerMin} blendedCommissionPct=${blendedCommissionPct}`,
      );

      let graceTimeMs = 0;
      if (now > new Date(session.end_time)) {
        graceTimeMs = now - new Date(session.end_time);
      }

      const totalBufferTime = (session.total_buffer_time || 0) + graceTimeMs;

      const newEndTime = new Date(
        new Date(session.end_time).getTime() +
        additionalMinutes * 60000 +
        graceTimeMs,
      );

      const updatedSession = await ConsultationSession.findByIdAndUpdate(
        sessionId,
        {
          $set: {
            duration_minutes: totalNewMinutes,
            end_time: newEndTime,
            last_extended_at: now,
            total_buffer_time: totalBufferTime,
            ...(freePromo
              ? {
                // promotional minutes first, then the astrologer's rate
                rate_per_minute: newRatePerMin,
                commission_pct: newCommissionPct,
                is_promotional: true,
                promotion_id: freePromo.promotionId,
                promotionalDuration: freePromoMinutes,
                promotional_rate: freePromo.rate,
                promotional_commission_pct: freePromo.commissionPct,
              }
              : splitPromo
              ? {
                // promo minutes keep their own rate; these hold the
                // astrologer's rate for the minutes after them
                rate_per_minute: splitRatePerMin,
                commission_pct: splitCommissionPct,
                promotional_rate: promoRate,
                promotional_commission_pct: promoCommissionPct,
                promotionalDuration:
                  Number(session.promotionalDuration || 0) + promoTopUpMinutes,
              }
              : {
                rate_per_minute: blendedRatePerMin,       // blended, not overwritten
                commission_pct: blendedCommissionPct,     // blended, not overwritten
              }),
            total_amount: Number(
              (
                (session.total_amount || 0) +
                newAmount
              ).toFixed(2),
            ),
          },
        },
        { new: true },
      );

      await updateSession(sessionId, updatedSession.toObject());

      const oldTimeouts = socketManager.sessionTimeouts.get(sessionId);
      if (oldTimeouts) {
        clearTimeout(oldTimeouts.durationTimeout);
        clearTimeout(oldTimeouts.finalTimeout);
      }

      const bufferMs = 60000;
      const endTimeMs = new Date(updatedSession.end_time).getTime();
      const actualRemainingMs = Math.max(endTimeMs - Date.now(), 0);

      const durationTimeout = setTimeout(() => {
        logger.info(
          `[EXTEND TIMER] Session ${sessionId} reached scheduled end time`,
        );
        socketManager.io
          .to(`user_${session.astrologer_user_id}`)
          .emit("session_duration_completed", {
            sessionId,
            timestamp: Date.now(),
            message:
              "Session duration completed. Please wait while we process the session.",
          });
      }, actualRemainingMs);

      const finalizeAfterExtendedTime = async () => {
        try {
          const latestSession = await ConsultationSession.findById(sessionId);
          if (!latestSession) return;

          const latestEndTime = new Date(latestSession.end_time).getTime();
          if (Date.now() < latestEndTime + bufferMs) {
            logger.info(
              `[EXTEND TIMER] Session extended again. Ignoring old timeout.`,
            );
            return;
          }
          // Customer is paying a recharge: keep the session open (the
          // extend that follows clears this timer). Not billed: the bill
          // uses the session's end time.
          if (
            latestSession.status === Enums.SERVICE.STATUS.ONGOING &&
            await isRechargeInProgress(
              latestSession.user_id,
              latestSession.start_time,
            )
          ) {
            logger.info(
              `[EXTEND TIMER] Session ${sessionId}: recharge in progress, waiting before auto-finalize.`,
            );
            socketManager.sessionTimeouts.set(sessionId, {
              durationTimeout: null,
              finalTimeout: setTimeout(
                finalizeAfterExtendedTime,
                RECHARGE_RECHECK_MS,
              ),
            });
            return;
          }

          await CacheService.clearAstrologerBusy(
            latestSession.astrologer_user_id,
          );
          await clearSession(sessionId);
          await clearInSession(sessionId);

          const statusReason =
            Enums.SERVICE.STATUS_REASON.COMPLETED.DURATION_EXPIRED;

          if (latestSession.is_promotional) {
            await reconcilePromotionalUsage({
              userId: latestSession.user_id,
              isPromotional: true,
              freeDuration: latestSession.freeDuration || 0,
              elapsedMinutes: latestSession.duration_minutes,
              sessionId,
            });
          }

          const result = await finalizeSession(
            sessionId,
            userId,
            statusReason,
            "Auto-ended after extended time",
          );

          if (result) {
            socketManager.io
              .to(`user_${result.session.user_id}`)
              .emit("chat_auto_completed", {
                sessionId: result.session._id,
                timestamp: Date.now(),
                message: "Session auto-completed after extended time.",
              });

            socketManager.io
              .to(`user_${result.session.astrologer_user_id}`)
              .emit("chat_auto_completed", {
                sessionId: result.session._id,
                timestamp: Date.now(),
                message: "Session auto-completed after extended time.",
              });

            socketManager.clearActiveSession(
              result.session.user_id,
              result.session.astrologer_user_id,
            );
            socketManager.sessionTimeouts.delete(sessionId);
          }
        } catch (err) {
          logger.error(
            `[EXTEND TIMER] Error finalizing session ${sessionId}:`,
            err,
          );
        }
      };
      const finalTimeout = setTimeout(
        finalizeAfterExtendedTime,
        actualRemainingMs + bufferMs,
      );

      socketManager.sessionTimeouts.set(sessionId, {
        durationTimeout,
        finalTimeout,
      });

      // During the free minutes the apps already count the paid minutes the
      // wallet covered at accept (shown_paid_minutes): send only the minutes
      // they are not counting yet, so their countdown matches the session.
      const alreadyShownMinutes =
        alreadyGrantedWalletMinutes === 0
          ? Number(session.shown_paid_minutes || 0)
          : 0;
      const appAdditionalMinutes = Math.max(
        0,
        additionalMinutes - alreadyShownMinutes,
      );

      const payload = {
        sessionId,
        additionalMinutes: appAdditionalMinutes,
        totalDuration: updatedSession.duration_minutes,
        remainingMinutes: appAdditionalMinutes,
        timestamp: Date.now(),
        message: `Session extended by ${appAdditionalMinutes} minutes.`,
        channelId: updatedSession.mode,
      };

      socketManager.io
        .to(`user_${updatedSession.astrologer_user_id}`)
        .emit("chat_session_extended", payload);

      return callback?.({
        success: true,
        additionalMinutes: appAdditionalMinutes,
        totalDuration: updatedSession.duration_minutes,
        remainingMinutes: appAdditionalMinutes,
        sessionId,
      });
    } catch (err) {
      logger.error("[SOCKET] chat_session_extend error:", err);
      return callback?.({
        success: false,
        message: "Failed to extend session.",
      });
    }
  });
  socket.on("chat_request_reject", async ({ sessionId, reason }, callback) => {
    try {
      const {
        getSession,
        updateSession,
        clearSession,
      } = require("../../utils/redis/sessionCacheService");

      logger.info(
        `[SOCKET] chat_request_reject userId=${userId} sessionId=${sessionId}`,
      );
      if (role !== Enums.USER.ROLE.ASTROLOGER) {
        return emitSocketError(
          socket,
          "chat_reject_error",
          "Only astrologers can reject chat requests.",
        );
      }
      const session = await getSession(sessionId);
      logger.info(
        `[SOCKET] Session fetched for rejection: ${JSON.stringify(session)}`,
      );
      if (!session || session.status !== Enums.SERVICE.STATUS.PENDING) {
        return emitSocketError(
          socket,
          "chat_reject_error",
          "Invalid or expired session.",
        );
      }
      const rejectionReason = reason || "Astrologer rejected the request";
      if (session.is_free) {
        (async () => {
          try {
            // await rollbackFreeSessionUsage(session.user_id, null);
          } catch (err) {
            logger.error(
              `Background rollbackFreeSessionUsage failed for user ${session.user_id}:`,
              err,
            );
          }
        })();
      }

      // ── Astrologer rejected before the session even started — nothing
      // was consumed, release the one-time promo claim unconditionally. ──
      if (session.is_promotional) {
        await releasePromotionalEligibility(session.user_id);
        logger.info(
          `[SOCKET] Released promo eligibility for userId=${session.user_id} due to astrologer rejection of sessionId=${sessionId}`,
        );
      }

      // await session.updateOne({
      //   status: Enums.SERVICE.STATUS.REJECTED,
      //   rejection_reason: rejectionReason,
      // });
      await clearSession(sessionId);

      const updatedSession = await ConsultationSession.findByIdAndUpdate(
        sessionId,
        {
          status: Enums.SERVICE.STATUS.CANCELLED,
          status_reason:
            Enums.SERVICE.STATUS_REASON.CANCELLED.ASTROLOGER_REJECTED,
          rejection_reason: rejectionReason,
        },
        { new: true },
      );
      socketManager.io
        .to(`user_${session.user_id}`)
        .emit("chat_request_rejected", {
          astrologerId: userId,
          sessionId,
          name: session?.astrologer_display_name || "Astrologer",
          reason: rejectionReason,
          timestamp: Date.now(),
          message: "Your chat request has been rejected.",
        });
      logger.info(
        `[SOCKET] chat_request_rejected emitted to user_${session.user_id}`,
      );
      return callback?.({ success: true });
    } catch (err) {
      logger.error("[SOCKET] chat_request_reject error:", err);
      return emitSocketError(
        socket,
        "chat_reject_error",
        "Internal error during reject.",
      );
    }
  });
  socket.on("chat_session_end", async ({ sessionId }, callback) => {
    logger.info(
      `[SOCKET] chat_session_end called for sessionId=${sessionId} by userId=${userId}`,
    );

    try {
      const {
        getSession,
        updateSession,
        clearSession,
      } = require("../../utils/redis/sessionCacheService");

      const session = await getSession(sessionId);
      logger.info(
        `[SOCKET] Fetched session from cache: ${JSON.stringify(session, null, 2)}`,
      );

      if (!session) {
        logger.warn(`[SOCKET] Session not found for sessionId=${sessionId}`);
        return emitSocketError(socket, "chat_end_error", "Session not found.");
      }

      if (
        ![
          session.user_id.toString(),
          session.astrologer_user_id.toString(),
        ].includes(userId.toString())
      ) {
        logger.warn(
          `[SOCKET] Unauthorized chat end attempt by userId=${userId} for sessionId=${sessionId}`,
        );
        return emitSocketError(
          socket,
          "chat_end_error",
          "Unauthorized action.",
        );
      }

      logger.info(
        `[SOCKET] Clearing astrologer busy status for astrologerId=${session.astrologer_user_id}`,
      );
      await CacheService.clearAstrologerBusy(session.astrologer_user_id);

      logger.info(`[SOCKET] Clearing session cache for sessionId=${sessionId}`);
      await clearSession(sessionId);
      await clearInSession(sessionId);
      logger.info(
        `[SOCKET] Clearing active session references and deleting session timeout`,
      );
      socketManager.clearActiveSession(
        session.user_id.toString(),
        session.astrologer_user_id.toString(),
      );
      const timeouts = socketManager.sessionTimeouts.get(sessionId);
      if (timeouts) {
        clearTimeout(timeouts.durationTimeout);
        clearTimeout(timeouts.finalTimeout);
      }
      socketManager.sessionTimeouts.delete(sessionId);

      const payload = {
        sessionId: session._id,
        endedBy: userId,
        timestamp: Date.now(),
        message: "Chat session ended manually.",
        channelId: session.mode,
      };

      logger.info(`[SOCKET] Emitting chat_manually_ended to user socket`);
      socketManager.io
        .to(`user_${session.user_id}`)
        .emit("chat_manually_ended", payload);

      const astroSockets = socketManager.userSockets.get(
        session.astrologer_user_id.toString(),
      );
      if (astroSockets && astroSockets.size > 0) {
        logger.info(
          `[SOCKET] Emitting chat_manually_ended to astrologer sockets`,
        );
        socketManager.io
          .to(`user_${session.astrologer_user_id}`)
          .emit("chat_manually_ended", payload);
      } else {
        logger.info(`[SOCKET] Astrologer offline, sending push notification`);
        await sendPushNotification(
          session.astrologer_user_id,
          "Chat Ended",
          payload.message,
          payload,
        );
      }

      logger.info(
        `[SOCKET] Callback sent to client for sessionId=${sessionId}`,
      );
      callback?.({
        success: true,
        message: "Session ended and notifications sent.",
      });

      // --- Background finalize ---
      (async () => {
        try {
          const now = new Date();
          const extensionCount = await getSessionExtendedCount(sessionId); // 0 if never extended
          logger.info(`[Session] Session extension count: ${extensionCount}`);
          const session = await ConsultationSession.findById(sessionId);
          if (!session) {
            logger.warn(
              `[SOCKET] Session not found for sessionId=${sessionId}`,
            );
            return;
          }
          if (extensionCount > 1) {
            session.end_time = now;
            await session.save();
          } else {
            if (!session.end_time || now < session.end_time) {
              logger.info(
                `[SOCKET] Updating session end_time to now: ${now.toISOString()} for sessionId=${sessionId}`,
              );
              session.end_time = now;
              await session.save();
            } else {
              logger.info(
                `[SOCKET] End time already passed, not updating end_time for sessionId=${sessionId}`,
              );
            }
          }
          logger.info(
            `[SOCKET] finalizeSession completed for sessionId=${sessionId}`,
          );

          // ── Promo reconciliation: figure out how many minutes were
          // ACTUALLY consumed (real start_time -> real end_time we just
          // set above), and only keep the promo "used" if that exceeds
          // the free minutes the user was given. If the user ended the
          // chat while still within their free minutes (e.g. free=2min,
          // ended at 1min), the promo was never touched — release it. ──
          if (session.is_promotional) {
            const freeDur = session.freeDuration || 0;
            const elapsedMs =
              new Date(session.end_time) - new Date(session.start_time);
            const elapsedMinutes = Math.max(0, Math.ceil(elapsedMs / 60000));
            await reconcilePromotionalUsage({
              userId: session.user_id,
              isPromotional: true,
              freeDuration: freeDur,
              elapsedMinutes,
              sessionId,
            });
          }

          const isAstrologer =
            userId.toString() === session.astrologer_user_id.toString();
          console.log(
            `User ${userId} is ${isAstrologer ? "Astrologer" : "User"} for session ${sessionId}`,
          );
          const statusReason = isAstrologer
            ? Enums.SERVICE.STATUS_REASON.COMPLETED.ASTROLOGER_ENDED
            : Enums.SERVICE.STATUS_REASON.COMPLETED.USER_ENDED;
          await finalizeSession(sessionId, userId, statusReason);
        } catch (err) {
          logger.error(
            "[SOCKET] chat_session_end background finalize error:",
            err,
          );
        }
      })();
    } catch (err) {
      logger.error("[SOCKET] chat_session_end error:", err);
      return emitSocketError(
        socket,
        "chat_end_error",
        "Failed to end session.",
      );
    }
  });
  socket.on("chat_session_rejoin", async ({ sessionId }, callback) => {
    try {
      const { getSession } = require("../../utils/redis/sessionCacheService");

      const session = await getSession(sessionId);
      if (!session || session.status !== Enums.SERVICE.STATUS.ONGOING) {
        return callback?.({
          success: false,
          message: "Invalid or inactive session.",
        });
      }

      // IMPORTANT: Mark the user as IN-SESSION
      await setInSession(sessionId, userId, true);
      logger.info(
        `[SessionFlag] sessionId=${sessionId} userId=${userId} inSession set to TRUE (rejoin)`,
      );

      const now = new Date();
      const remainingMs = new Date(session.end_time) - now;
      if (remainingMs <= 0) {
        return callback?.({
          success: false,
          message: "Session already expired.",
        });
      }

      const remainingMinutes = Math.max(0, Math.floor(remainingMs / 60000));

      const payload = {
        astrologerId: session.astrologer_user_id,
        astrologer_id: session.astrologer_id,
        sessionId: session._id,
        chatId: session.chat_id,
        duration: remainingMinutes,
        ratePerMinute: session.rate_per_minute,
        totalAmount: session.total_amount,
        startTime: session.start_time,
        endTime: session.end_time,
        timestamp: Date.now(),
        message: "Session rejoined successfully.",
      };
      socketManager.io
        .to(`user_${session.user_id}`)
        .emit("chat_session_rejoined", payload);
      socketManager.io
        .to(`user_${session.astrologer_user_id}`)
        .emit("chat_session_rejoined", payload);
      callback?.({ success: true, session: payload });
    } catch (err) {
      logger.error("[SOCKET] chat_session_rejoin error:", err);
      return callback?.({
        success: false,
        message: "Failed to rejoin session.",
      });
    }
  });
  socket.on("kundli_activity", async ({ sessionId, activity, tab }) => {
    try {
      const { getSession } = require("../../utils/redis/sessionCacheService");
      const CacheService = require("../../utils/redis/cacheService");
      if (role !== Enums.USER.ROLE.ASTROLOGER) return;
      const session = await getSession(sessionId);
      if (!session || session.status !== Enums.SERVICE.STATUS.ONGOING) return;
      const userId = session.user_id.toString();
      let message = "Astrologer is reviewing your Kundli";
      if (tab) {
        message = `Astrologer is reviewing your ${tab} chart`;
      }
      const userSockets = socketManager.userSockets.get(userId);
      if (!userSockets) return;
      const redisKey = `kundli:user:${userId}:D1`;
      let d1Chart;
      if (activity === "START") {
        d1Chart = await CacheService.get(redisKey);
      }

      for (const sockId of userSockets) {
        socketManager.io.to(sockId).emit("kundli_activity", {
          sessionId,
          activity,
          tab,
          message,
          ...(activity === "START" && d1Chart ? { d1Chart } : {}),
          timestamp: Date.now(),
        });
      }

      logger.info(
        `[SOCKET] kundli_activity → ${activity} (${tab}) session=${sessionId}`,
      );
    } catch (err) {
      logger.error("[SOCKET] kundli_activity error", err);
    }
  });
  socket.on("is_session_active", async ({ sessionId }, callback) => {
    logger.info(
      `[SOCKET] is_session_active called for sessionId=${sessionId} by userId=${userId}`,
    );
    try {
      const { getSession } = require("../../utils/redis/sessionCacheService");
      const session = await getSession(sessionId);
      logger.info(
        `[SOCKET] Fetched session from cache: ${JSON.stringify(session)}`,
      );
      if (!session) {
        return callback?.({
          success: true,
          isActive: false,
          isMember: false,
        });
      }
      const isMember = [
        session.user_id?.toString(),
        session.astrologer_user_id?.toString(),
      ].includes(userId.toString());
      if (!isMember) {
        logger.warn(
          `[SOCKET] User ${userId} is not member of sessionId=${sessionId}`,
        );
        return callback?.({
          success: true,
          isActive: false,
          isMember: false,
        });
      }
      const isActive = session.is_active === true;
      return callback?.({
        success: true,
        isActive,
        isMember: true,
      });
    } catch (err) {
      logger.error("[SOCKET] is_session_active error:", err);
      return callback?.({
        success: false,
        error: "Failed to check session status",
      });
    }
  });
}
module.exports = handleChatRequestEvents;
