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
    /\ UNCHANGED <<worldVars, storedRun, lastOutcome, alarmArmed, driver, eventVars, kills, faults>>

Next_SingleStageSweep == NextOf(ReconcileActions, OnAlarm \/ AlarmSweepQuery \/ Broken_SingleStageSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_SingleStageSweep == Init /\ [][Next_SingleStageSweep]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(OnAlarm \/ AlarmSweepQuery \/ Broken_SingleStageSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_DuplicateTabOpen ==
    /\ DriverIn("open") /\ FreeTabs # {}
    /\ LET first == CHOOSE t \in FreeTabs : \A other \in FreeTabs : t <= other
           rest == FreeTabs \ {first}
       IN /\ rest # {}
          /\ LET second == CHOOSE t \in rest : \A other \in rest : t <= other
             IN /\ tabs' = [tabs EXCEPT ![first] = NewRunTab, ![second] = NewRunTab]
                /\ driver' = [driver EXCEPT !.phase = "keep", !.tab = first, !.signInCount = @ + 1]
    /\ worker' = ResetQuiet
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, eventVars, metaVars>>

Next_NonAtomicClaim == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_DuplicateTabOpen, PopupActions)
Spec_NonAtomicClaim == Init /\ [][Next_NonAtomicClaim]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_DuplicateTabOpen) /\ WF_vars(PopupTimeout)

Broken_RecordBeforeAlarmClaim ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ storedRun' = NewStoredRun(FALSE)
    /\ tabIdsReset' = FALSE
    /\ audit' = [audit EXCEPT !.sawRefusal = FALSE]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, retryLocked,
                   tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, worker,
                   popup, alarmTick, installWake, otherPresses, kills, faults>>

Broken_RecordBeforeAlarmArm ==
    /\ DriverIn("arm") /\ worker' = ResetQuiet
    /\ alarmArmed' = TRUE /\ driver' = [driver EXCEPT !.phase = "record"]
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, metaVars>>

Next_RecordBeforeAlarm == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleStop \/ Broken_RecordBeforeAlarmClaim, Broken_RecordBeforeAlarmArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_RecordBeforeAlarm == Init /\ [][Next_RecordBeforeAlarm]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleStop \/ Broken_RecordBeforeAlarmClaim) /\ WF_vars(Broken_RecordBeforeAlarmArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_NoWatchdogClaim ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ tabIdsReset' = FALSE
    /\ audit' = [audit EXCEPT !.sawRefusal = FALSE]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, retryLocked,
                   tabVars, storageVars, worker, popup, alarmTick, installWake, otherPresses, kills, faults>>

Next_NoWatchdog == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleStop \/ Broken_NoWatchdogClaim, DriverActions, PopupActions)
Spec_NoWatchdog == Init /\ [][Next_NoWatchdog]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleStop \/ Broken_NoWatchdogClaim) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_NoLiveWatchdogAlarm ==
    /\ WorkerReady /\ alarmTick /\ worker.alarmPhase = "none" /\ ~(DriverLive /\ driver.phase \in {"crashed", "dead"})
    /\ OnAlarm

Next_NoLiveWatchdog == NextOf(ReconcileActions, Broken_NoLiveWatchdogAlarm \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_NoLiveWatchdog == Init /\ [][Next_NoLiveWatchdog]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(Broken_NoLiveWatchdogAlarm \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_AnswerBeforeRecordClip ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ ~retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ alarmArmed' = TRUE
    /\ tabIdsReset' = FALSE
    /\ inFlightTab' = 0
    /\ inFlightSent' = 0
    /\ clipReplies' = <<>>
    /\ popup' = IF popup = "clip" THEN "open" ELSE popup
    /\ audit' = [audit EXCEPT !.sawRefusal = FALSE, !.answeredUnrecorded = @ \/ popup = "clip"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker,
                   alarmTick, installWake, otherPresses, kills, faults>>

Next_AnswerBeforeRecord == NextOf(ReconcileActions, AlarmActions, HandleHello \/ HandleStop \/ Broken_AnswerBeforeRecordClip, DriverActions, PopupActions)
Spec_AnswerBeforeRecord == Init /\ [][Next_AnswerBeforeRecord]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandleHello \/ HandleStop \/ Broken_AnswerBeforeRecordClip) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_EarlyJoinClip ==
    /\ WorkerReady /\ inbox.clip > 0 /\ DriverLive /\ ~storedRun.active
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ popup' = IF popup = "clip" THEN "open" ELSE popup
    /\ audit' = [audit EXCEPT !.answeredUnrecorded = @ \/ popup = "clip"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, faults>>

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

Broken_PopupBeforeReadyHello ==
    /\ WorkerUp /\ worker.reconcilePhase # "ready" /\ inbox.hello
    /\ inbox' = [inbox EXCEPT !.hello = FALSE]
    /\ popup' = IF popup = "hello" THEN "open" ELSE popup
    /\ audit' = [audit EXCEPT !.staleDeadOnOpen = @ \/ (popup = "hello" /\ storedRun.active /\ ~DriverLive)]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, faults>>

Next_PopupBeforeReady == NextOf(ReconcileActions, AlarmActions, HandlerActions \/ Broken_PopupBeforeReadyHello, DriverActions, PopupActions)
Spec_PopupBeforeReady == Init /\ [][Next_PopupBeforeReady]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions \/ Broken_PopupBeforeReadyHello) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_NoReconcileArm ==
    /\ WorkerUp /\ worker.reconcilePhase = "arm"
    /\ worker' = [worker EXCEPT !.reconcilePhase = "ready"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Next_NoReconcile == NextOf(ReconcileGet \/ Broken_NoReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ DeadQuery(field) \/ DeadRemove(field)), AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_NoReconcile == Init /\ [][Next_NoReconcile]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ Broken_NoReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ DeadQuery(field) \/ DeadRemove(field))) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_MemoryRecord ==
    /\ DriverIn("record") /\ worker' = ResetQuiet
    /\ popup' = IF popup = "clip" THEN "open" ELSE popup
    /\ driver' = [driver EXCEPT !.phase = "open"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, inbox, alarmTick, installWake, otherPresses, metaVars>>

Next_MemoryRecord == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ Broken_MemoryRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_MemoryRecord == Init /\ [][Next_MemoryRecord]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ Broken_MemoryRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_ForgetOutcomeContext ==
    /\ DriverIn("context") /\ worker' = ResetQuiet /\ ReadRequestOutcome(driver.tab) = "blocked"
    /\ audit' = [audit EXCEPT !.sawRefusal = TRUE]
    /\ driver' = [driver EXCEPT !.phase = "decide", !.outcome = "blocked"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, eventVars, kills, faults>>

Next_ForgetOutcome == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ Broken_ForgetOutcomeContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_ForgetOutcome == Init /\ [][Next_ForgetOutcome]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ Broken_ForgetOutcomeContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_NoClipWriteAheadReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "blocked"
    /\ worker' = ResetQuiet
    /\ clipReplies' = Tail(clipReplies)
    /\ inFlightTab' = IF inFlightSent = 0 /\ Len(Tail(clipReplies)) = 0 THEN 0 ELSE inFlightTab
    /\ audit' = [audit EXCEPT !.sawRefusal = TRUE]
    /\ driver' = [driver EXCEPT !.pendingHalt = "blocked"]
    /\ UNCHANGED <<worldVars, tabs, inFlightSent, storageVars, eventVars, kills, faults>>

Next_NoClipWriteAhead == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ Broken_NoClipWriteAheadReceive \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_NoClipWriteAhead == Init /\ [][Next_NoClipWriteAhead]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ Broken_NoClipWriteAheadReceive \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_StopFirstClipDone ==
    /\ DriverIn("clip") /\ inFlightSent = 0 /\ Len(clipReplies) = 0
    /\ driver.stop /\ driver.pendingHalt = "blocked"
    /\ worker' = ResetQuiet
    /\ DecideOutcome("stopped", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, metaVars>>

Next_StopFirst == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_StopFirstClipDone, PopupActions)
Spec_StopFirst == Init /\ [][Next_StopFirst]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_StopFirstClipDone) /\ WF_vars(PopupTimeout)

Broken_NoSweepDeadQuery(field) ==
    /\ WorkerUp /\ worker[field] = IF field = "reconcilePhase" THEN "query" ELSE "deadQuery"
    /\ worker' = [worker EXCEPT ![field] = IF field = "reconcilePhase" THEN "remove" ELSE "deadRemove",
                                !.sweepSnapshot = {}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Broken_NoSweepAlarmQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "sweepRemove", !.sweepSnapshot = {}]
    /\ tabs' = RemarkTabs(RemarkTabs(tabs, "resweep", "resweeping"), "sweep", "sweeping")
    /\ sweepMarks' = IF "sweep" \in sweepMarks THEN (sweepMarks \ {"sweep"}) \cup {"sweeping"} ELSE sweepMarks
    /\ resweepMarks' = IF "resweep" \in resweepMarks THEN (resweepMarks \ {"resweep"}) \cup {"resweeping"} ELSE resweepMarks
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storedRun, lastOutcome,
                   alarmArmed, driver, eventVars, metaVars>>

Next_NoSweep == NextOf(ReconcileGet \/ ReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ Broken_NoSweepDeadQuery(field) \/ DeadRemove(field)), OnAlarm \/ Broken_NoSweepAlarmQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_NoSweep == Init /\ [][Next_NoSweep]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ ReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ Broken_NoSweepDeadQuery(field) \/ DeadRemove(field))) /\ WF_vars(OnAlarm \/ Broken_NoSweepAlarmQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_FixedMarkDeadQuery(field) ==
    /\ WorkerUp /\ worker[field] = IF field = "reconcilePhase" THEN "query" ELSE "deadQuery"
    /\ worker' = [worker EXCEPT ![field] = IF field = "reconcilePhase" THEN "remove" ELSE "deadRemove",
                                !.sweepSnapshot = {t \in Tabs : MarkedLocation(t) /\ tabs[t].mark \in (ActiveSweepMarks \cup {"retired"}) /\ ~tabs[t].active}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Next_FixedMark == NextOf(ReconcileGet \/ ReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ Broken_FixedMarkDeadQuery(field) \/ DeadRemove(field)), AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_FixedMark == Init /\ [][Next_FixedMark]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ ReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ Broken_FixedMarkDeadQuery(field) \/ DeadRemove(field))) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_TrustStaleIdDeadQuery(field) ==
    /\ WorkerUp /\ worker[field] = IF field = "reconcilePhase" THEN "query" ELSE "deadQuery"
    /\ LET stale == IF tabIdsReset THEN {t \in Tabs : tabs[t].loc # "none" /\ tabs[t].owner = "user"} ELSE {}
       IN worker' = [worker EXCEPT ![field] = IF field = "reconcilePhase" THEN "remove" ELSE "deadRemove",
                                   !.sweepSnapshot = {t \in Tabs : SweepableTab(t)} \cup stale]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

Next_TrustStaleId == NextOf(ReconcileGet \/ ReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ Broken_TrustStaleIdDeadQuery(field) \/ DeadRemove(field)), AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_TrustStaleId == Init /\ [][Next_TrustStaleId]_vars /\ EnvFairness /\ WF_vars(ReconcileGet \/ ReconcileArm \/ (\E field \in {"reconcilePhase", "alarmPhase"} : DeadWriteOff(field) \/ Broken_TrustStaleIdDeadQuery(field) \/ DeadRemove(field))) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_SweepActiveAlarmQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "sweepRemove",
                                !.sweepSnapshot = {t \in Tabs : MarkedLocation(t) /\ tabs[t].mark \in ActiveSweepMarks}]
    /\ tabs' = RemarkTabs(RemarkTabs(tabs, "resweep", "resweeping"), "sweep", "sweeping")
    /\ sweepMarks' = IF "sweep" \in sweepMarks THEN (sweepMarks \ {"sweep"}) \cup {"sweeping"} ELSE sweepMarks
    /\ resweepMarks' = IF "resweep" \in resweepMarks THEN (resweepMarks \ {"resweep"}) \cup {"resweeping"} ELSE resweepMarks
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storedRun, lastOutcome,
                   alarmArmed, driver, eventVars, metaVars>>

Next_SweepActive == NextOf(ReconcileActions, OnAlarm \/ Broken_SweepActiveAlarmQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_SweepActive == Init /\ [][Next_SweepActive]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(OnAlarm \/ Broken_SweepActiveAlarmQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_KeepSweepMarkRemove ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepRemove"
    /\ tabs' = ShutTabs(tabs, worker.sweepSnapshot)
    /\ worker' = [worker EXCEPT !.alarmPhase = "none", !.sweepSnapshot = {}]
    /\ ClearInFlightOn(worker.sweepSnapshot)
    /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
    /\ UNCHANGED <<worldVars, storageVars, driver, eventVars, kills, faults>>

Next_KeepSweepMark == NextOf(ReconcileActions, OnAlarm \/ AlarmSweepQuery \/ Broken_KeepSweepMarkRemove \/ AlarmSweepAdvance \/ AlarmClear, HandlerActions, DriverActions, PopupActions)
Spec_KeepSweepMark == Init /\ [][Next_KeepSweepMark]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(OnAlarm \/ AlarmSweepQuery \/ Broken_KeepSweepMarkRemove \/ AlarmSweepAdvance \/ AlarmClear) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_CloseFailForgottenSettle ==
    /\ DriverIn("settle") /\ driver.closeFailed /\ worker' = ResetQuiet
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = driver.outcome
    /\ retryLocked' = (driver.outcome = "blocked")
    /\ tabs' = RemarkTabs(tabs, "current", "retired")
    /\ audit' = [audit EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome), !.sawRefusal = FALSE]
    /\ driver' = IF ~HasAnySweep THEN [IdleDriver EXCEPT !.phase = "clear"] ELSE IdleDriver
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset,
                   inFlightTab, inFlightSent, clipReplies, sweepMarks, resweepMarks, alarmArmed, eventVars, kills, faults>>

Next_CloseFailForgotten == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_CloseFailForgottenSettle, PopupActions)
Spec_CloseFailForgotten == Init /\ [][Next_CloseFailForgotten]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_CloseFailForgottenSettle) /\ WF_vars(PopupTimeout)

Broken_ClearBeforeCloseDecide ==
    /\ DriverIn("decide") /\ driver.tab # 0 /\ driver.outcome # "tabClosed" /\ worker' = ResetQuiet
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = driver.outcome
    /\ retryLocked' = (driver.outcome = "blocked")
    /\ audit' = [audit EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome), !.sawRefusal = FALSE]
    /\ driver' = [driver EXCEPT !.phase = "close"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset,
                   tabVars, sweepMarks, resweepMarks, alarmArmed, eventVars, kills, faults>>

Next_ClearBeforeClose == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_ClearBeforeCloseDecide, PopupActions)
Spec_ClearBeforeClose == Init /\ [][Next_ClearBeforeClose]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_ClearBeforeCloseDecide) /\ WF_vars(PopupTimeout)

Broken_AlarmClearedFirstDecide ==
    /\ DriverIn("decide") /\ worker' = ResetQuiet
    /\ alarmArmed' = FALSE
    /\ driver' = [driver EXCEPT !.phase = IF driver.tab # 0 /\ driver.outcome # "tabClosed" THEN "close" ELSE "settle"]
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, metaVars>>

Next_AlarmClearedFirst == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ Broken_AlarmClearedFirstDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_AlarmClearedFirst == Init /\ [][Next_AlarmClearedFirst]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ Broken_AlarmClearedFirstDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_ClearAlarmOnSettleFail ==
    /\ DriverIn("settle") /\ "StorageFail" \notin DisabledFaults /\ SpendFault
    /\ worker' = ResetQuiet
    /\ alarmArmed' = FALSE
    /\ driver' = IdleDriver
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, kills, audit>>

Next_ClearAlarmOnSettleFail == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_ClearAlarmOnSettleFail, PopupActions)
Spec_ClearAlarmOnSettleFail == Init /\ [][Next_ClearAlarmOnSettleFail]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_ClearAlarmOnSettleFail) /\ WF_vars(PopupTimeout)

Next_NoDeadline == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_NoDeadline == Init /\ [][Next_NoDeadline]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_NoStopCheckLaunch ==
    /\ DriverIn("clip") /\ driver.remaining > 0 /\ inFlightSent + Len(clipReplies) < MaxInFlight
    /\ driver.stop /\ driver.pendingHalt = "none"
    /\ worker' = ResetQuiet
    /\ inFlightTab' = driver.tab /\ inFlightSent' = inFlightSent + 1
    /\ driver' = [driver EXCEPT !.remaining = @ - 1]
    /\ audit' = [audit EXCEPT !.clipAfterStop = TRUE]
    /\ UNCHANGED <<worldVars, tabs, clipReplies, storageVars, eventVars, kills, faults>>

Next_NoStopCheck == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_NoStopCheckLaunch, PopupActions)
Spec_NoStopCheck == Init /\ [][Next_NoStopCheck]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_NoStopCheckLaunch) /\ WF_vars(PopupTimeout)

Broken_RetryAfterStopReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) = 0 /\ inFlightSent > 0
    /\ ReadTransport(driver.tab) # "none" /\ driver.stop
    /\ worker' = ResetQuiet
    /\ audit' = [audit EXCEPT !.clipAfterStop = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, kills, faults>>

Next_RetryAfterStop == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_RetryAfterStopReceive, PopupActions)
Spec_RetryAfterStop == Init /\ [][Next_RetryAfterStop]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_RetryAfterStopReceive) /\ WF_vars(PopupTimeout)

Broken_NoFinallyOpen ==
    /\ DriverIn("open") /\ SpendFault /\ worker' = ResetQuiet
    /\ driver' = [driver EXCEPT !.phase = "dead"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, eventVars, kills, audit>>

Next_NoFinally == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_NoFinallyOpen, PopupActions)
Spec_NoFinally == Init /\ [][Next_NoFinally]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_NoFinallyOpen) /\ WF_vars(PopupTimeout)

Broken_BounceLoopReceive ==
    /\ DriverIn("clip") /\ Len(clipReplies) > 0 /\ Head(clipReplies) = "signedOut"
    /\ worker' = ResetQuiet
    /\ tabs' = [tabs EXCEPT ![driver.tab].loc = "signin"]
    /\ inFlightTab' = 0 /\ inFlightSent' = 0 /\ clipReplies' = <<>>
    /\ driver' = [driver EXCEPT !.phase = "poll", !.signInCount = @ + 1]
    /\ UNCHANGED <<worldVars, storageVars, eventVars, metaVars>>

Next_BounceLoop == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_BounceLoopReceive, PopupActions)
Spec_BounceLoop == Init /\ [][Next_BounceLoop]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_BounceLoopReceive) /\ WF_vars(PopupTimeout)

Broken_AlarmNeverCleared ==
    /\ DriverIn("clear") /\ worker' = ResetQuiet /\ driver' = IdleDriver
    /\ UNCHANGED <<worldVars, tabVars, storageVars, eventVars, metaVars>>

Next_AlarmNeverCleared == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ Broken_AlarmNeverCleared, PopupActions)
Spec_AlarmNeverCleared == Init /\ [][Next_AlarmNeverCleared]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ Broken_AlarmNeverCleared) /\ WF_vars(PopupTimeout)

Broken_NoRefusedSignInProbe ==
    /\ DriverIn("probe") /\ tabs[driver.tab].loc = "refused" /\ worker' = ResetQuiet
    /\ audit' = [audit EXCEPT !.sawRefusal = TRUE]
    /\ DecideOutcome("interrupted", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, kills, faults>>

Next_NoRefusedSignIn == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ Broken_NoRefusedSignInProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_NoRefusedSignIn == Init /\ [][Next_NoRefusedSignIn]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ Broken_NoRefusedSignInProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_ProbeAnywhere ==
    /\ DriverIn("probe") /\ tabs[driver.tab].loc = "errorPage" /\ worker' = ResetQuiet
    /\ DecideOutcome("blocked", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, metaVars>>

Next_ProbeAnywhere == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ Broken_ProbeAnywhere
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_ProbeAnywhere == Init /\ [][Next_ProbeAnywhere]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ Broken_ProbeAnywhere
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

Broken_AutoResumeGet ==
    /\ WorkerUp /\ worker.reconcilePhase = "get" /\ ~storedRun.active /\ ~DriverLive
    /\ worker' = [worker EXCEPT !.reconcilePhase = "ready"]
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ alarmArmed' = TRUE
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, eventVars, metaVars>>

Next_AutoResume == NextOf(ReconcileActions \/ Broken_AutoResumeGet, AlarmActions, HandlerActions, DriverActions, PopupActions)
Spec_AutoResume == Init /\ [][Next_AutoResume]_vars /\ EnvFairness /\ WF_vars(ReconcileActions \/ Broken_AutoResumeGet) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_IgnoreRetryLockClip ==
    /\ WorkerReady /\ inbox.clip > 0 /\ ~DriverLive /\ ~storedRun.active /\ retryLocked
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ ClaimRun
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker,
                   popup, alarmTick, installWake, otherPresses, kills, faults>>

Next_IgnoreRetryLock == NextOf(ReconcileActions, AlarmActions, HandlerActions \/ Broken_IgnoreRetryLockClip, DriverActions, PopupActions)
Spec_IgnoreRetryLock == Init /\ [][Next_IgnoreRetryLock]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions \/ Broken_IgnoreRetryLockClip) /\ WF_vars(DriverActions) /\ WF_vars(PopupTimeout)

Broken_UnboundedInFlightLaunch ==
    /\ DriverIn("clip") /\ driver.remaining > 0 /\ inFlightSent + Len(clipReplies) = MaxInFlight
    /\ ~driver.stop /\ driver.pendingHalt = "none" /\ inFlightSent < MaxInFlight + 1
    /\ worker' = ResetQuiet
    /\ inFlightTab' = driver.tab /\ inFlightSent' = inFlightSent + 1
    /\ driver' = [driver EXCEPT !.remaining = @ - 1]
    /\ UNCHANGED <<worldVars, tabs, clipReplies, storageVars, eventVars, metaVars>>

Next_UnboundedInFlight == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverActions \/ Broken_UnboundedInFlightLaunch, PopupActions)
Spec_UnboundedInFlight == Init /\ [][Next_UnboundedInFlight]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverActions \/ Broken_UnboundedInFlightLaunch) /\ WF_vars(PopupTimeout)

Broken_SkipRemainingList ==
    /\ DriverIn("list") /\ ReadRequestOutcome(driver.tab) = "none" /\ ~driver.stop /\ unclippedLeft > 0
    /\ worker' = ResetQuiet
    /\ DecideOutcome("nothingToClip", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, metaVars>>

Next_SkipRemaining == NextOf(ReconcileActions, AlarmActions, HandlerActions, DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ Broken_SkipRemainingList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear, PopupActions)
Spec_SkipRemaining == Init /\ [][Next_SkipRemaining]_vars /\ EnvFairness /\ WF_vars(ReconcileActions) /\ WF_vars(AlarmActions) /\ WF_vars(HandlerActions) /\ WF_vars(DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
               \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ Broken_SkipRemainingList
               \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
               \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear) /\ WF_vars(PopupTimeout)

=============================================================================
