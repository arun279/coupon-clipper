------------------------------- MODULE Mutants -------------------------------
EXTENDS Clipper

NextOf(reconcile, alarm, handlers, driverActs, popupActs) ==
    \/ WakeWorker \/ reconcile \/ alarm \/ IdleStop \/ handlers
    \/ driverActs \/ DriverCrash
    \/ AlarmFire \/ popupActs \/ WorldActions \/ LifecycleActions

EnvFairness ==
    /\ WF_vars(WakeWorker)
    /\ WF_vars(AlarmFire)
    /\ WF_vars(GoOnline)
    /\ WF_vars(KrogerRecovers)
    /\ WF_vars(RetryLockExpires)
    /\ WF_vars(BrowserOpen)
    /\ WF_vars(ClipLands)
    /\ \A t \in Tabs : SF_vars(SignInLands(t)) /\ WF_vars(ConnectAuthLands(t))
    /\ SF_vars(RetryPress)

DriverWithout(phase) == DriverActions /\ driver.phase # phase

Broken_SingleStageSweepRemove ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepRemove"
    /\ LET shut == ShutTabs(tabs, worker.sweepSnapshot)
           retired == RemarkTabs(RemarkTabs(shut, "resweeping", "retired"), "sweeping", "retired")
       IN /\ tabs' = retired
          /\ sweepMarks' = sweepMarks \ {"sweeping"}
          /\ resweepMarks' = resweepMarks \ {"resweeping"}
          /\ worker' = [worker EXCEPT !.alarmPhase = "advance", !.sweepSnapshot = {}]
          /\ ClearInFlightOn(worker.sweepSnapshot)
          /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
    /\ UNCHANGED <<worldVars, storedRun, lastOutcome, alarmArmed, driver, eventVars, kills, faults, stopPressed>>

Next_SingleStageSweep == NextOf(ReconcileActions, (AlarmActions /\ worker.alarmPhase # "sweepRemove") \/ Broken_SingleStageSweepRemove, HandlerActions, DriverActions, PopupActions)
Spec_SingleStageSweep == Init /\ [][Next_SingleStageSweep]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars((AlarmActions /\ worker.alarmPhase # "sweepRemove") \/ Broken_SingleStageSweepRemove) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_AdvanceOnRemoveFail ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepRemove" /\ SpendFault
    /\ LET retired == RemarkTabs(tabs, "resweeping", "retired")
           promoted == RemarkTabs(retired, "sweeping", "resweep")
       IN /\ tabs' = promoted
          /\ sweepMarks' = sweepMarks \ {"sweeping"}
          /\ resweepMarks' = (resweepMarks \ {"resweeping"}) \cup (IF "sweeping" \in sweepMarks THEN {"resweep"} ELSE {})
          /\ worker' = [worker EXCEPT !.alarmPhase = "advance", !.sweepSnapshot = {}]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storedRun, lastOutcome, alarmArmed, driver, eventVars, kills, stopPressed, audit>>

Next_AdvanceOnRemoveFail == NextOf(ReconcileActions, AlarmActions \/ Broken_AdvanceOnRemoveFail, HandlerActions, DriverActions, PopupActions)
Spec_AdvanceOnRemoveFail == Init /\ [][Next_AdvanceOnRemoveFail]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions \/ Broken_AdvanceOnRemoveFail) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_DuplicateTabOpen ==
    /\ DriverIn("open") /\ FreeTabs # {}
    /\ LET first == CHOOSE t \in FreeTabs : \A other \in FreeTabs : t <= other
           rest == FreeTabs \ {first}
       IN /\ rest # {}
          /\ LET second == CHOOSE t \in rest : \A other \in rest : t <= other
             IN /\ tabs' = [tabs EXCEPT ![first] = NewRunTab, ![second] = NewRunTab]
                /\ driver' = [driver EXCEPT !.phase = "keep", !.tab = first, !.signInCount = @ + 1]
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, inFlightTab, inFlightSent, clipReplies, storageVars, eventVars, metaVars>>

Next_DuplicateTab == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_DuplicateTabOpen, PopupActions)
Spec_DuplicateTab == Init /\ [][Next_DuplicateTab]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_DuplicateTabOpen) /\ WF_vars(PopupTimeout)

Broken_RecordBeforeAlarmClaim ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ storedRun' = NewStoredRun(FALSE)
    /\ tabIdsReset' = FALSE /\ stepAlarms' = 0
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.sawRefusal = FALSE, !.stopPersisted = FALSE]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, worker,
                   popup, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Broken_RecordBeforeAlarmArm ==
    /\ DriverIn("arm") /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ alarmArmed' = TRUE /\ driver' = [driver EXCEPT !.phase = "record"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, metaVars>>

Next_RecordBeforeAlarm == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleStop \/ Broken_RecordBeforeAlarmClaim, DriverWithout("arm") \/ Broken_RecordBeforeAlarmArm, PopupActions)
Spec_RecordBeforeAlarm == Init /\ [][Next_RecordBeforeAlarm]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleStop \/ Broken_RecordBeforeAlarmClaim) /\ WF_vars(DriverWithout("arm") \/ Broken_RecordBeforeAlarmArm) /\ WF_vars(PopupTimeout)

Broken_NoWatchdogClaim ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ tabIdsReset' = FALSE /\ stepAlarms' = 0
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.sawRefusal = FALSE, !.stopPersisted = FALSE]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   tabVars, storageVars, worker, popup, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_NoWatchdog == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleStop \/ Broken_NoWatchdogClaim, DriverActions, PopupActions)
Spec_NoWatchdog == Init /\ [][Next_NoWatchdog]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleStop \/ Broken_NoWatchdogClaim) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_NoLiveWatchdogAlarm ==
    /\ WorkerReady /\ alarmTick /\ worker.alarmPhase = "none" /\ ~worker.pendingSettle /\ DriverLive
    /\ alarmTick' = FALSE
    /\ worker' = [worker EXCEPT !.alarmPhase = IF HasAnySweep THEN "sweepQuery" ELSE "none"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, popup, inbox, installWake, otherPresses, metaVars>>

Next_NoLiveWatchdog == NextOf(ReconcileActions, (OnAlarm /\ ~DriverLive) \/ Broken_NoLiveWatchdogAlarm \/ RescueQuery \/ RescueRemove \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_NoLiveWatchdog == Init /\ [][Next_NoLiveWatchdog]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars((OnAlarm /\ ~DriverLive) \/ Broken_NoLiveWatchdogAlarm \/ RescueQuery \/ RescueRemove \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_OneTickWatchdogAlarm ==
    /\ WorkerReady /\ alarmTick /\ worker.alarmPhase = "none" /\ ~worker.pendingSettle /\ DriverLive /\ worker.quietTicks = 1
    /\ alarmTick' = FALSE
    /\ driver' = IdleDriver
    /\ stepAlarms' = 0
    /\ popup' = IF popup \in {"clip", "running"} THEN "open" ELSE popup
    /\ IF storedRun.active
       THEN /\ WriteOffDeadRun(DriverHealthy)
            /\ worker' = [worker EXCEPT !.alarmPhase = "rescueQuery", !.quietTicks = 0]
            /\ UNCHANGED alarmArmed
       ELSE /\ worker' = [worker EXCEPT !.alarmPhase = IF HasAnySweep THEN "none" ELSE "clear", !.quietTicks = 0]
            /\ alarmArmed' = HasAnySweep
            /\ audit' = [ClearRunAudit(audit) EXCEPT !.rescuedHealthy = @ \/ DriverHealthy]
            /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, inFlightTab, inFlightSent, clipReplies, resweepMarks,
                   inbox, installWake, otherPresses, kills, faults, stopPressed>>

Next_OneTickWatchdog == NextOf(ReconcileActions, (OnAlarm /\ ~(DriverLive /\ worker.quietTicks = 1)) \/ Broken_OneTickWatchdogAlarm \/ RescueQuery \/ RescueRemove \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_OneTickWatchdog == Init /\ [][Next_OneTickWatchdog]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars((OnAlarm /\ ~(DriverLive /\ worker.quietTicks = 1)) \/ Broken_OneTickWatchdogAlarm \/ RescueQuery \/ RescueRemove \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_AnswerBeforeRecordClip ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ ClaimRun
    /\ popup' = IF popup = "clip" THEN "running" ELSE popup
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker,
                   alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_AnswerBeforeRecord == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleStop \/ Broken_AnswerBeforeRecordClip, DriverActions, PopupActions)
Spec_AnswerBeforeRecord == Init /\ [][Next_AnswerBeforeRecord]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleStop \/ Broken_AnswerBeforeRecordClip) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_EarlyJoinClip ==
    /\ WorkerReady /\ inbox.clip > 0 /\ DriverLive /\ ~storedRun.active
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ popup' = IF popup = "clip" THEN "running" ELSE popup
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, metaVars>>

Next_EarlyJoin == NextOf(ReconcileActions, AlarmActions, HandlerActions \/ Broken_EarlyJoinClip, DriverActions, PopupActions)
Spec_EarlyJoin == Init /\ [][Next_EarlyJoin]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions \/ Broken_EarlyJoinClip) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Next_NoPressTimeout == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions, PopupOpen \/ PopupClose \/ PressClip \/ PressOther \/ RetryPress \/ PressStop)
Spec_NoPressTimeout ==
    /\ Init
    /\ [][Next_NoPressTimeout]_vars
    /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions)

Next_DropMessage == NextOf(ReconcileActions, AlarmActions, HandleClip \/ HandleStop, DriverActions, PopupActions)
Spec_DropMessage ==
    /\ Init
    /\ [][Next_DropMessage]_vars
    /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleClip \/ HandleStop) /\ WF_vars(DriverActions)

Broken_RescueIgnoresPopupAlarm ==
    /\ WorkerReady /\ alarmTick /\ worker.alarmPhase = "none" /\ ~worker.pendingSettle /\ DriverLive /\ worker.quietTicks = 2
    /\ alarmTick' = FALSE
    /\ driver' = IdleDriver
    /\ stepAlarms' = 0
    /\ IF storedRun.active
       THEN /\ WriteOffDeadRun(DriverHealthy)
            /\ worker' = [worker EXCEPT !.alarmPhase = "rescueQuery", !.quietTicks = 0]
            /\ UNCHANGED alarmArmed
       ELSE /\ worker' = [worker EXCEPT !.alarmPhase = IF HasAnySweep THEN "none" ELSE "clear", !.quietTicks = 0]
            /\ alarmArmed' = HasAnySweep
            /\ audit' = [ClearRunAudit(audit) EXCEPT !.rescuedHealthy = @ \/ DriverHealthy]
            /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, inFlightTab, inFlightSent, clipReplies, resweepMarks,
                   popup, inbox, installWake, otherPresses, kills, faults, stopPressed>>

Next_RescueIgnoresPopup == NextOf(ReconcileActions, (OnAlarm /\ ~(~worker.pendingSettle /\ DriverLive /\ worker.quietTicks = 2)) \/ Broken_RescueIgnoresPopupAlarm \/ RescueQuery \/ RescueRemove \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_RescueIgnoresPopup ==
    /\ Init
    /\ [][Next_RescueIgnoresPopup]_vars
    /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars((OnAlarm /\ ~(~worker.pendingSettle /\ DriverLive /\ worker.quietTicks = 2)) \/ Broken_RescueIgnoresPopupAlarm \/ RescueQuery \/ RescueRemove \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions)

Broken_PopupBeforeReadyHello ==
    /\ WorkerUp /\ worker.reconcilePhase # "ready" /\ inbox.hello
    /\ inbox' = [inbox EXCEPT !.hello = FALSE]
    /\ popup' = IF popup = "hello" THEN "open" ELSE popup
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, metaVars>>

Next_PopupBeforeReady == NextOf(ReconcileActions, AlarmActions, HandlerActions \/ Broken_PopupBeforeReadyHello, DriverActions, PopupActions)
Spec_PopupBeforeReady == Init /\ [][Next_PopupBeforeReady]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions \/ Broken_PopupBeforeReadyHello) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_NoReconcileArm ==
    /\ WorkerUp /\ worker.reconcilePhase = "arm"
    /\ worker' = [worker EXCEPT !.reconcilePhase = "ready"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Next_NoReconcile == NextOf(ReconcileGet \/ Broken_NoReconcileArm \/ ReconcileQuery \/ ReconcileRemove, AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_NoReconcile == Init /\ [][Next_NoReconcile]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ Broken_NoReconcileArm \/ ReconcileQuery \/ ReconcileRemove) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_MemoryRecord ==
    /\ DriverIn("record") /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ popup' = IF popup = "clip" THEN "running" ELSE popup
    /\ driver' = [driver EXCEPT !.phase = "open"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, inbox, alarmTick, installWake, otherPresses, metaVars>>

Next_MemoryRecord == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("record") \/ Broken_MemoryRecord, PopupActions)
Spec_MemoryRecord == Init /\ [][Next_MemoryRecord]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("record") \/ Broken_MemoryRecord) /\ WF_vars(PopupTimeout)

Broken_ForgetOutcomeContext ==
    /\ DriverIn("context") /\ worker' = ResetQuiet /\ stepAlarms' = 0 /\ ReadRequestOutcome(driver.tab) = "blocked"
    /\ audit' = [audit EXCEPT !.sawRefusal = TRUE]
    /\ driver' = [driver EXCEPT !.phase = "decide", !.outcome = "blocked"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, eventVars, kills, faults, stopPressed>>

Next_ForgetOutcome == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("context") \/ Broken_ForgetOutcomeContext, PopupActions)
Spec_ForgetOutcome == Init /\ [][Next_ForgetOutcome]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("context") \/ Broken_ForgetOutcomeContext) /\ WF_vars(PopupTimeout)

Broken_NoClipWriteAheadReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "blocked"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ clipReplies' = Tail(clipReplies)
    /\ inFlightTab' = IF inFlightSent = 0 /\ Len(Tail(clipReplies)) = 0 THEN 0 ELSE inFlightTab
    /\ audit' = [audit EXCEPT !.sawRefusal = TRUE, !.haltSeen = TRUE]
    /\ driver' = [driver EXCEPT !.pendingHalt = "blocked"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, inFlightSent, storageVars, eventVars, kills, faults, stopPressed>>

Next_NoClipWriteAhead == NextOf(ReconcileActions, AlarmActions, HandlerActions, (DriverActions /\ ~(driver.phase = "clip" /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "blocked")) \/ Broken_NoClipWriteAheadReceive, PopupActions)
Spec_NoClipWriteAhead == Init /\ [][Next_NoClipWriteAhead]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars((DriverActions /\ ~(driver.phase = "clip" /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "blocked")) \/ Broken_NoClipWriteAheadReceive) /\ WF_vars(PopupTimeout)

Broken_StopFirstClipDone ==
    /\ DriverIn("clip") /\ inFlightSent = 0 /\ Len(clipReplies) = 0
    /\ driver.stop /\ driver.pendingHalt = "blocked"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ DecideOutcome("stopped", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, metaVars>>

Next_StopFirst == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_StopFirstClipDone, PopupActions)
Spec_StopFirst == Init /\ [][Next_StopFirst]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_StopFirstClipDone) /\ WF_vars(PopupTimeout)

Broken_NoSweepReconcileQuery ==
    /\ WorkerUp /\ worker.reconcilePhase = "query"
    /\ worker' = [worker EXCEPT !.reconcilePhase = "remove", !.sweepSnapshot = {}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Broken_NoSweepRescueQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "rescueQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "rescueRemove", !.sweepSnapshot = {}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Broken_NoSweepAlarmQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "sweepRemove", !.sweepSnapshot = {}]
    /\ tabs' = RemarkTabs(RemarkTabs(tabs, "resweep", "resweeping"), "sweep", "sweeping")
    /\ sweepMarks' = IF "sweep" \in sweepMarks THEN (sweepMarks \ {"sweep"}) \cup {"sweeping"} ELSE sweepMarks
    /\ resweepMarks' = IF "resweep" \in resweepMarks THEN (resweepMarks \ {"resweep"}) \cup {"resweeping"} ELSE resweepMarks
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storedRun, lastOutcome,
                   alarmArmed, driver, eventVars, metaVars>>

Next_NoSweep == NextOf(ReconcileGet \/ ReconcileArm \/ Broken_NoSweepReconcileQuery \/ ReconcileRemove, OnAlarm \/ Broken_NoSweepRescueQuery \/ RescueRemove \/ Broken_NoSweepAlarmQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_NoSweep == Init /\ [][Next_NoSweep]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ ReconcileArm \/ Broken_NoSweepReconcileQuery \/ ReconcileRemove) /\ WF_vars(OnAlarm \/ Broken_NoSweepRescueQuery \/ RescueRemove \/ Broken_NoSweepAlarmQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_FixedMarkReconcileQuery ==
    /\ WorkerUp /\ worker.reconcilePhase = "query"
    /\ worker' = [worker EXCEPT !.reconcilePhase = "remove",
                                !.sweepSnapshot = {t \in Tabs : MarkedLocation(t) /\ tabs[t].mark \in (ActiveSweepMarks \cup {"retired"}) /\ ~tabs[t].active}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Next_FixedMark == NextOf(ReconcileGet \/ ReconcileArm \/ Broken_FixedMarkReconcileQuery \/ ReconcileRemove, AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_FixedMark == Init /\ [][Next_FixedMark]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ ReconcileArm \/ Broken_FixedMarkReconcileQuery \/ ReconcileRemove) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_TrustStaleIdReconcileQuery ==
    /\ WorkerUp /\ worker.reconcilePhase = "query"
    /\ LET stale == IF tabIdsReset THEN {t \in Tabs : tabs[t].loc # "none" /\ tabs[t].owner = "user"} ELSE {}
       IN worker' = [worker EXCEPT !.reconcilePhase = "remove",
                                   !.sweepSnapshot = {t \in Tabs : SweepableTab(t)} \cup stale]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Next_TrustStaleId == NextOf(ReconcileGet \/ ReconcileArm \/ Broken_TrustStaleIdReconcileQuery \/ ReconcileRemove, AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_TrustStaleId == Init /\ [][Next_TrustStaleId]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ ReconcileArm \/ Broken_TrustStaleIdReconcileQuery \/ ReconcileRemove) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_SweepActiveAlarmQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "sweepRemove",
                                !.sweepSnapshot = {t \in Tabs : MarkedLocation(t) /\ tabs[t].mark \in ActiveSweepMarks}]
    /\ tabs' = RemarkTabs(RemarkTabs(tabs, "resweep", "resweeping"), "sweep", "sweeping")
    /\ sweepMarks' = IF "sweep" \in sweepMarks THEN (sweepMarks \ {"sweep"}) \cup {"sweeping"} ELSE sweepMarks
    /\ resweepMarks' = IF "resweep" \in resweepMarks THEN (resweepMarks \ {"resweep"}) \cup {"resweeping"} ELSE resweepMarks
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storedRun, lastOutcome,
                   alarmArmed, driver, eventVars, metaVars>>

Next_SweepActive == NextOf(ReconcileActions, (AlarmActions /\ worker.alarmPhase # "sweepQuery") \/ Broken_SweepActiveAlarmQuery, HandlerActions, DriverActions, PopupActions)
Spec_SweepActive == Init /\ [][Next_SweepActive]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars((AlarmActions /\ worker.alarmPhase # "sweepQuery") \/ Broken_SweepActiveAlarmQuery) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_KeepSweepMarkRemove ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepRemove"
    /\ tabs' = ShutTabs(tabs, worker.sweepSnapshot)
    /\ worker' = [worker EXCEPT !.alarmPhase = "none", !.sweepSnapshot = {}]
    /\ ClearInFlightOn(worker.sweepSnapshot)
    /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
    /\ UNCHANGED <<worldVars, storageVars, driver, eventVars, kills, faults, stopPressed>>

Next_KeepSweepMark == NextOf(ReconcileActions, (AlarmActions /\ worker.alarmPhase # "sweepRemove") \/ Broken_KeepSweepMarkRemove, HandlerActions, DriverActions, PopupActions)
Spec_KeepSweepMark == Init /\ [][Next_KeepSweepMark]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars((AlarmActions /\ worker.alarmPhase # "sweepRemove") \/ Broken_KeepSweepMarkRemove) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_CloseFailForgottenSettle ==
    /\ DriverIn("settle") /\ driver.closeFailed /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = driver.outcome
    /\ retryLocked' = (driver.outcome = "blocked")
    /\ tabs' = RemarkTabs(tabs, "current", "retired")
    /\ popup' = IF popup = "running" THEN "open" ELSE popup
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome),
                                             !.sawRefusal = FALSE,
                                             !.stopPersisted = FALSE,
                                             !.blockedCooldown = @ \/ audit.sawRefusal]
    /\ driver' = IF ~HasAnySweep THEN [IdleDriver EXCEPT !.phase = "clear"] ELSE IdleDriver
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, tabIdsReset,
                   inFlightTab, inFlightSent, clipReplies, sweepMarks, resweepMarks, alarmArmed,
                   inbox, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_CloseFailForgotten == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_CloseFailForgottenSettle, PopupActions)
Spec_CloseFailForgotten == Init /\ [][Next_CloseFailForgotten]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_CloseFailForgottenSettle) /\ WF_vars(PopupTimeout)

Broken_ClearBeforeCloseDecide ==
    /\ DriverIn("decide") /\ driver.tab # 0 /\ driver.outcome # "tabClosed" /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = driver.outcome
    /\ retryLocked' = (driver.outcome = "blocked")
    /\ popup' = IF popup = "running" THEN "open" ELSE popup
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome),
                                             !.sawRefusal = FALSE,
                                             !.stopPersisted = FALSE,
                                             !.blockedCooldown = @ \/ audit.sawRefusal]
    /\ driver' = [driver EXCEPT !.phase = "close"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, tabIdsReset,
                   tabVars, sweepMarks, resweepMarks, alarmArmed, inbox, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_ClearBeforeClose == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_ClearBeforeCloseDecide, PopupActions)
Spec_ClearBeforeClose == Init /\ [][Next_ClearBeforeClose]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_ClearBeforeCloseDecide) /\ WF_vars(PopupTimeout)

Broken_AlarmClearedFirstDecide ==
    /\ DriverIn("decide") /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ alarmArmed' = FALSE
    /\ driver' = [driver EXCEPT !.phase = IF driver.tab # 0 /\ driver.outcome # "tabClosed" THEN "close" ELSE "settle"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, metaVars>>

Next_AlarmClearedFirst == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("decide") \/ Broken_AlarmClearedFirstDecide, PopupActions)
Spec_AlarmClearedFirst == Init /\ [][Next_AlarmClearedFirst]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("decide") \/ Broken_AlarmClearedFirstDecide) /\ WF_vars(PopupTimeout)

Broken_ClearAlarmOnSettleFail ==
    /\ DriverIn("settle") /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ alarmArmed' = FALSE
    /\ driver' = IdleDriver
    /\ audit' = ClearRunAudit(audit)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, kills, stopPressed>>

Next_ClearAlarmOnSettleFail == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_ClearAlarmOnSettleFail, PopupActions)
Spec_ClearAlarmOnSettleFail == Init /\ [][Next_ClearAlarmOnSettleFail]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_ClearAlarmOnSettleFail) /\ WF_vars(PopupTimeout)

Next_NoDeadline == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("poll") \/ DriverPoll, PopupActions)
Spec_NoDeadline == Init /\ [][Next_NoDeadline]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("poll") \/ DriverPoll) /\ WF_vars(PopupTimeout)

Broken_NoStopCheckLaunch ==
    /\ DriverIn("clip") /\ driver.remaining > 0 /\ inFlightSent + Len(clipReplies) < MaxInFlight
    /\ driver.stop /\ driver.pendingHalt = "none"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ inFlightTab' = driver.tab /\ inFlightSent' = inFlightSent + 1
    /\ driver' = [driver EXCEPT !.remaining = @ - 1]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, clipReplies, storageVars, eventVars, metaVars>>

Next_NoStopCheck == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_NoStopCheckLaunch, PopupActions)
Spec_NoStopCheck == Init /\ [][Next_NoStopCheck]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_NoStopCheckLaunch) /\ WF_vars(PopupTimeout)

Broken_StopIgnored ==
    /\ WorkerReady /\ inbox.stop
    /\ inbox' = [inbox EXCEPT !.stop = FALSE]
    /\ popup' = IF popup = "stop" THEN (IF storedRun.active THEN "running" ELSE "open") ELSE popup
    /\ IF DriverLive
       THEN audit' = [audit EXCEPT !.stopDelivered = TRUE]
       ELSE UNCHANGED audit
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_StopIgnored == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleClip \/ Broken_StopIgnored, DriverActions, PopupActions)
Spec_StopIgnored == Init /\ [][Next_StopIgnored]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleClip \/ Broken_StopIgnored) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_ForgetStoredStop ==
    /\ WorkerReady /\ inbox.stop
    /\ inbox' = [inbox EXCEPT !.stop = FALSE]
    /\ popup' = IF popup = "stop" THEN (IF storedRun.active THEN "running" ELSE "open") ELSE popup
    /\ IF DriverLive
       THEN /\ driver' = [driver EXCEPT !.stop = TRUE]
            /\ audit' = [audit EXCEPT !.stopDelivered = TRUE, !.stopPersisted = @ \/ storedRun.active]
       ELSE UNCHANGED <<driver, audit>>
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_ForgetStoredStop == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleClip \/ Broken_ForgetStoredStop, DriverActions, PopupActions)
Spec_ForgetStoredStop == Init /\ [][Next_ForgetStoredStop]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleClip \/ Broken_ForgetStoredStop) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_RetryAfterStopReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) > 0 /\ Head(clipReplies) \in {"failing", "refused"}
    /\ driver.stop /\ inFlightSent < Coupons
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ clipReplies' = Tail(clipReplies)
    /\ inFlightTab' = driver.tab /\ inFlightSent' = inFlightSent + 1
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, storageVars, driver, eventVars, metaVars>>

Next_RetryAfterStop == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_RetryAfterStopReceive, PopupActions)
Spec_RetryAfterStop == Init /\ [][Next_RetryAfterStop]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_RetryAfterStopReceive) /\ WF_vars(PopupTimeout)

Broken_LaunchAfterHalt ==
    /\ DriverIn("clip") /\ driver.remaining > 0 /\ inFlightSent + Len(clipReplies) < MaxInFlight
    /\ ~driver.stop /\ driver.pendingHalt # "none"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ inFlightTab' = driver.tab /\ inFlightSent' = inFlightSent + 1
    /\ driver' = [driver EXCEPT !.remaining = @ - 1]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, clipReplies, storageVars, eventVars, metaVars>>

Next_LaunchAfterHalt == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_LaunchAfterHalt, PopupActions)
Spec_LaunchAfterHalt == Init /\ [][Next_LaunchAfterHalt]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_LaunchAfterHalt) /\ WF_vars(PopupTimeout)

Broken_IgnoreRefusedStreakReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "refused"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ LET rest == Tail(clipReplies)
           nextSeq == IF audit.refusedSeq < RefuseLimit THEN audit.refusedSeq + 1 ELSE RefuseLimit
       IN /\ clipReplies' = rest
          /\ inFlightTab' = IF inFlightSent = 0 /\ Len(rest) = 0 THEN 0 ELSE inFlightTab
          /\ audit' = [audit EXCEPT !.refusedSeq = nextSeq, !.haltSeen = @ \/ nextSeq = RefuseLimit]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, inFlightSent, storageVars, driver, eventVars, kills, faults, stopPressed>>

Next_IgnoreRefusedStreak == NextOf(ReconcileActions, AlarmActions, HandlerActions, (DriverActions /\ ~(driver.phase = "clip" /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "refused")) \/ Broken_IgnoreRefusedStreakReceive, PopupActions)
Spec_IgnoreRefusedStreak == Init /\ [][Next_IgnoreRefusedStreak]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars((DriverActions /\ ~(driver.phase = "clip" /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "refused")) \/ Broken_IgnoreRefusedStreakReceive) /\ WF_vars(PopupTimeout)

Broken_NoFinallyOpen ==
    /\ DriverIn("open") /\ SpendFault /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ driver' = IdleDriver
    /\ audit' = ClearRunAudit(audit)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, eventVars, kills, stopPressed>>

Next_NoFinally == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_NoFinallyOpen, PopupActions)
Spec_NoFinally == Init /\ [][Next_NoFinally]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_NoFinallyOpen) /\ WF_vars(PopupTimeout)

Broken_DropResetQuietPoll ==
    /\ DriverIn("poll") /\ tabs[driver.tab].loc = "coupons" /\ online /\ ~driver.stop
    /\ stepAlarms' = 0
    /\ GoPhase("context", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, worker, eventVars, metaVars>>

Next_DropResetQuiet == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_DropResetQuietPoll, PopupActions)
Spec_DropResetQuiet == Init /\ [][Next_DropResetQuiet]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_DropResetQuietPoll) /\ WF_vars(PopupTimeout)

Broken_BounceLoopReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "signedOut"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ tabs' = [tabs EXCEPT ![driver.tab].loc = "signin", ![driver.tab].connectTicks = 0]
    /\ inFlightTab' = 0 /\ inFlightSent' = 0 /\ clipReplies' = <<>>
    /\ driver' = [driver EXCEPT !.phase = "poll", !.signInCount = @ + 1]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, storageVars, eventVars, metaVars>>

Next_BounceLoop == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_BounceLoopReceive, PopupActions)
Spec_BounceLoop == Init /\ [][Next_BounceLoop]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_BounceLoopReceive) /\ WF_vars(PopupTimeout)

Broken_AlarmNeverCleared ==
    /\ DriverIn("clear") /\ worker' = ResetQuiet /\ stepAlarms' = 0 /\ driver' = IdleDriver
    /\ audit' = ClearRunAudit(audit)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, eventVars, kills, faults, stopPressed>>

Next_AlarmNeverCleared == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("clear") \/ Broken_AlarmNeverCleared, PopupActions)
Spec_AlarmNeverCleared == Init /\ [][Next_AlarmNeverCleared]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("clear") \/ Broken_AlarmNeverCleared) /\ WF_vars(PopupTimeout)

Broken_NoRefusedSignInProbe ==
    /\ DriverIn("probe") /\ tabs[driver.tab].loc = "refused" /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ audit' = [audit EXCEPT !.sawRefusal = TRUE]
    /\ DecideOutcome("interrupted", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, kills, faults, stopPressed>>

Next_NoRefusedSignIn == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("probe") \/ Broken_NoRefusedSignInProbe, PopupActions)
Spec_NoRefusedSignIn == Init /\ [][Next_NoRefusedSignIn]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("probe") \/ Broken_NoRefusedSignInProbe) /\ WF_vars(PopupTimeout)

Broken_ProbeAnywhere ==
    /\ DriverIn("probe") /\ tabs[driver.tab].loc = "errorPage" /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ DecideOutcome("blocked", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, metaVars>>

Next_ProbeAnywhere == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("probe") \/ Broken_ProbeAnywhere, PopupActions)
Spec_ProbeAnywhere == Init /\ [][Next_ProbeAnywhere]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("probe") \/ Broken_ProbeAnywhere) /\ WF_vars(PopupTimeout)

Broken_AutoResumeGet ==
    /\ WorkerUp /\ worker.reconcilePhase = "get" /\ ~storedRun.active /\ ~DriverLive
    /\ worker' = [worker EXCEPT !.reconcilePhase = "ready"]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ alarmArmed' = TRUE
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, metaVars>>

Next_AutoResume == NextOf(ReconcileActions \/ Broken_AutoResumeGet, AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_AutoResume == Init /\ [][Next_AutoResume]_vars /\ EnvFairness /\ WF_vars(ReconcileActions \/ Broken_AutoResumeGet) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_AutoRetry ==
    /\ WorkerReady /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ lastOutcome \in RetryableOutcomes /\ inbox.clip = 0
    /\ ClaimRun
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker, eventVars, kills, faults, stopPressed>>

Next_AutoRetry == NextOf(ReconcileActions, AlarmActions, HandlerActions \/ Broken_AutoRetry, DriverActions, PopupActions)
Spec_AutoRetry == Init /\ [][Next_AutoRetry]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions \/ Broken_AutoRetry) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_IgnoreRetryLockClip ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ ClaimRun
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker,
                   popup, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_IgnoreRetryLock == NextOf(ReconcileActions, AlarmActions, HandlerActions \/ Broken_IgnoreRetryLockClip, DriverActions, PopupActions)
Spec_IgnoreRetryLock == Init /\ [][Next_IgnoreRetryLock]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions \/ Broken_IgnoreRetryLockClip) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_NoRetryLockSettle ==
    /\ DriverIn("settle") /\ driver.outcome = "blocked" /\ stepAlarms' = 0
    /\ worker' = ResetQuiet
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = driver.outcome
    /\ retryLocked' = FALSE
    /\ sweepMarks' = IF driver.closeFailed THEN sweepMarks \cup {"sweep"} ELSE sweepMarks
    /\ tabs' = RemarkTabs(tabs, "current", IF driver.closeFailed THEN "sweep" ELSE "retired")
    /\ popup' = IF popup = "running" THEN "open" ELSE popup
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome),
                                             !.sawRefusal = FALSE,
                                             !.stopPersisted = FALSE,
                                             !.blockedCooldown = @ \/ audit.sawRefusal]
    /\ driver' = IF ~driver.closeFailed /\ ~HasAnySweep THEN [IdleDriver EXCEPT !.phase = "clear"] ELSE IdleDriver
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, tabIdsReset,
                   inFlightTab, inFlightSent, clipReplies, resweepMarks, alarmArmed,
                   inbox, alarmTick, installWake, otherPresses, kills, faults, stopPressed>>

Next_NoRetryLock == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_NoRetryLockSettle, PopupActions)
Spec_NoRetryLock == Init /\ [][Next_NoRetryLock]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_NoRetryLockSettle) /\ WF_vars(PopupTimeout)

Broken_UnboundedInFlightLaunch ==
    /\ DriverIn("clip") /\ driver.remaining > 0 /\ inFlightSent + Len(clipReplies) = MaxInFlight
    /\ ~driver.stop /\ driver.pendingHalt = "none" /\ inFlightSent < Coupons
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ inFlightTab' = driver.tab /\ inFlightSent' = inFlightSent + 1
    /\ driver' = [driver EXCEPT !.remaining = @ - 1]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, clipReplies, storageVars, eventVars, metaVars>>

Next_UnboundedInFlight == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_UnboundedInFlightLaunch, PopupActions)
Spec_UnboundedInFlight == Init /\ [][Next_UnboundedInFlight]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_UnboundedInFlightLaunch) /\ WF_vars(PopupTimeout)

Broken_SkipRemainingList ==
    /\ DriverIn("list") /\ ReadRequestOutcome(driver.tab) = "none" /\ ~driver.stop /\ unclippedLeft > 0
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ DecideOutcome("nothingToClip", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, metaVars>>

Next_SkipRemaining == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverWithout("list") \/ Broken_SkipRemainingList, PopupActions)
Spec_SkipRemaining == Init /\ [][Next_SkipRemaining]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverWithout("list") \/ Broken_SkipRemainingList) /\ WF_vars(PopupTimeout)

=============================================================================
