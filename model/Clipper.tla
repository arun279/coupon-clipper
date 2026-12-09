------------------------------- MODULE Clipper -------------------------------
EXTENDS Types

Init ==
    /\ browser = "open"
    /\ extension = "on"
    /\ online = TRUE
    /\ kroger = "ok"
    /\ session \in {"in", "lapsed"}
    /\ unclippedLeft = Coupons
    /\ refusedCount = 0
    /\ tabIdsReset = FALSE
    /\ retryLocked = FALSE
    /\ stepAlarms = 0
    /\ tabs = [t \in Tabs |-> EmptyTab]
    /\ inFlightTab = 0
    /\ inFlightSent = 0
    /\ clipReplies = <<>>
    /\ storedRun = NoStoredRun
    /\ lastOutcome = "none"
    /\ sweepMarks = {}
    /\ resweepMarks = {}
    /\ alarmArmed = FALSE
    /\ worker = IdleWorker
    /\ driver = IdleDriver
    /\ popup = "closed"
    /\ inbox = EmptyInbox
    /\ alarmTick = FALSE
    /\ installWake = TRUE
    /\ otherPresses = 0
    /\ kills = 0
    /\ faults = 0
    /\ stopPressed = FALSE
    /\ audit = CleanAudit

WorkerUp == worker.up /\ browser = "open" /\ extension = "on"
WorkerReady == WorkerUp /\ worker.reconcilePhase = "ready"
DriverLive == driver.phase # "none"
DriverHealthy == driver.phase \in DriverPhases
DriverIn(phase) == WorkerUp /\ driver.phase = phase
HasAnySweep == sweepMarks # {} \/ resweepMarks # {}
WorkerIdle == WorkerReady /\ worker.alarmPhase = "none" /\ ~worker.pendingSettle /\ ~DriverLive /\ ~alarmTick

SpendFault == faults < MaxFaults /\ faults' = faults + 1

MarkedLocation(t) == tabs[t].loc \in {"signin", "coupons", "refused", "errorPage"}
ActiveSweepMarks == sweepMarks \cup resweepMarks
SweepableTab(t) == MarkedLocation(t) /\ tabs[t].mark \in ActiveSweepMarks /\ ~tabs[t].active

HeldTabs == {driver.tab, inFlightTab} \cup worker.sweepSnapshot
FreeTabs == {t \in Tabs : tabs[t].loc = "none" /\ t \notin HeldTabs}

HitsUserTab(tabSet) == \E t \in tabSet : tabs[t].loc # "none" /\ tabs[t].owner = "user"
ShutTabs(tabMap, tabSet) == [t \in Tabs |-> IF t \in tabSet THEN EmptyTab ELSE tabMap[t]]
RemarkTabs(tabMap, fromMark, toMark) ==
    [t \in Tabs |-> IF tabMap[t].mark = fromMark THEN [tabMap[t] EXCEPT !.mark = toMark] ELSE tabMap[t]]

DeadOutcome(run) ==
    IF run.outcome # "none" THEN run.outcome
    ELSE IF run.stop THEN "stopped"
    ELSE "interrupted"

HidesRefusal(outcome) == audit.sawRefusal /\ outcome # "blocked"

HidesRefusalDead(outcome) == audit.sawRefusal /\ ~audit.refusalWriteFailed /\ outcome # "blocked"

ReadTransport(t) ==
    IF tabs[t].loc = "none" THEN "tabClosed"
    ELSE IF tabs[t].frozen \/ tabs[t].loc # "coupons" \/ ~online THEN "interrupted"
    ELSE "none"

ReadKrogerHalt ==
    IF kroger = "refusing" THEN "blocked"
    ELSE IF session # "in" THEN "needsSignIn"
    ELSE IF kroger = "failing" THEN "failing"
    ELSE IF kroger = "changed" THEN "outdated"
    ELSE "none"

ReadRequestOutcome(t) ==
    IF ReadTransport(t) # "none" THEN ReadTransport(t) ELSE ReadKrogerHalt

ReplyToOutcome == [
    signedOut |-> "needsSignIn",
    blocked |-> "blocked",
    failing |-> "failing",
    cardFull |-> "cardFull",
    outdated |-> "outdated"
]

MergeHalt(existing, incoming) ==
    IF existing = "blocked" \/ incoming = "blocked" THEN "blocked"
    ELSE IF existing # "none" THEN existing
    ELSE incoming

ClearInFlightOn(tabSet) ==
    IF inFlightTab \in tabSet /\ ~(DriverIn("clip") /\ driver.tab \in tabSet)
    THEN inFlightTab' = 0 /\ inFlightSent' = 0 /\ clipReplies' = <<>>
    ELSE UNCHANGED <<inFlightTab, inFlightSent, clipReplies>>

ClearRunAudit(a) == [a EXCEPT !.stopDelivered = FALSE, !.haltSeen = FALSE, !.refusedSeq = 0]

WorkerMemoryLost ==
    /\ worker' = IdleWorker
    /\ driver' = IdleDriver
    /\ inbox' = EmptyInbox
    /\ alarmTick' = FALSE
    /\ stepAlarms' = 0
    /\ audit' = ClearRunAudit(audit)

ResetQuiet == [worker EXCEPT !.quietTicks = 0]

WriteOffWith(outcome, rescued, liveOutcome) ==
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = outcome
    /\ retryLocked' = (outcome = "blocked")
    /\ sweepMarks' = sweepMarks \cup {"sweep"}
    /\ tabs' = RemarkTabs(tabs, "current", "sweep")
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.hidRefusal = @ \/ (IF liveOutcome THEN HidesRefusal(outcome) ELSE HidesRefusalDead(outcome)),
                                             !.sawRefusal = FALSE,
                                             !.refusalWriteFailed = FALSE,
                                             !.stopPersisted = FALSE,
                                             !.blockedCooldown = @ \/ (outcome = "blocked") \/ (IF liveOutcome THEN audit.sawRefusal ELSE audit.sawRefusal /\ ~audit.refusalWriteFailed),
                                             !.rescuedHealthy = @ \/ rescued]

WriteOffDeadRun(rescued) == WriteOffWith(DeadOutcome(storedRun), rescued, FALSE)

PendingSettleOutcome ==
    IF worker.pendingOutcome # "none" THEN worker.pendingOutcome ELSE DeadOutcome(storedRun)

-----------------------------------------------------------------------------

WakeWorker ==
    /\ ~worker.up /\ browser = "open" /\ extension = "on"
    /\ alarmTick \/ inbox.hello \/ inbox.clip > 0 \/ inbox.stop \/ installWake
    /\ worker' = [IdleWorker EXCEPT !.up = TRUE, !.reconcilePhase = "get"]
    /\ installWake' = FALSE
    /\ \/ /\ alarmArmed' = IF installWake THEN TRUE ELSE alarmArmed
          /\ UNCHANGED faults
       \/ /\ installWake /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
          /\ UNCHANGED alarmArmed
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   driver, popup, inbox, alarmTick, otherPresses, kills, stopPressed, audit>>

ReconcileGet ==
    /\ WorkerUp /\ worker.reconcilePhase = "get"
    /\ \/ /\ worker' = [worker EXCEPT !.reconcilePhase = "arm"]
          /\ alarmArmed' = (storedRun.active \/ HasAnySweep)
          /\ UNCHANGED faults
       \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
          /\ UNCHANGED <<worker, alarmArmed>>
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   driver, eventVars, kills, stopPressed, audit>>

ReconcileArm ==
    /\ WorkerUp /\ worker.reconcilePhase = "arm"
    /\ IF storedRun.active
       THEN \/ /\ WriteOffDeadRun(FALSE)
               /\ popup' = IF popup = "running" THEN "open" ELSE popup
               /\ worker' = [worker EXCEPT !.reconcilePhase = "query"]
               /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                              tabIdsReset, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                              resweepMarks, alarmArmed, driver, inbox, alarmTick, installWake, otherPresses,
                              kills, faults, stopPressed>>
            \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
               /\ worker' = [worker EXCEPT !.reconcilePhase = "get"]
               /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, kills, stopPressed, audit>>
       ELSE IF HasAnySweep
       THEN /\ worker' = [worker EXCEPT !.reconcilePhase = "query"]
            /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>
       ELSE /\ worker' = [worker EXCEPT !.reconcilePhase = "ready"]
            /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

ReconcileQuery ==
    /\ WorkerUp /\ worker.reconcilePhase = "query"
    /\ worker' = [worker EXCEPT !.reconcilePhase = "remove",
                                !.sweepSnapshot = {t \in Tabs : SweepableTab(t)}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

ReconcileRemove ==
    /\ WorkerUp /\ worker.reconcilePhase = "remove"
    /\ worker' = [worker EXCEPT !.reconcilePhase = "ready", !.sweepSnapshot = {}]
    /\ \/ /\ tabs' = ShutTabs(tabs, worker.sweepSnapshot)
          /\ ClearInFlightOn(worker.sweepSnapshot)
          /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
          /\ UNCHANGED faults
       \/ /\ SpendFault
          /\ UNCHANGED <<tabVars, audit>>
    /\ UNCHANGED <<worldVars, storageVars, driver, eventVars, kills, stopPressed>>

IdleStop ==
    /\ WorkerReady /\ worker.alarmPhase = "none" /\ ~DriverLive /\ ~alarmTick
    /\ ~inbox.hello /\ inbox.clip = 0 /\ ~inbox.stop
    /\ WorkerMemoryLost
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, popup, installWake, otherPresses,
                   kills, faults, stopPressed>>

-----------------------------------------------------------------------------

OnAlarm ==
    /\ WorkerReady /\ alarmTick /\ worker.alarmPhase = "none"
    /\ alarmTick' = FALSE
    /\ IF worker.pendingSettle
       THEN \/ /\ WriteOffWith(PendingSettleOutcome, FALSE, worker.pendingOutcome # "none")
               /\ popup' = IF popup = "running" THEN "open" ELSE popup
               /\ worker' = [worker EXCEPT !.pendingSettle = FALSE, !.pendingOutcome = "none", !.alarmPhase = "rescueQuery", !.quietTicks = 0]
               /\ UNCHANGED <<stepAlarms, alarmArmed, driver, faults>>
            \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
               /\ UNCHANGED <<retryLocked, stepAlarms, tabs, storedRun, lastOutcome, sweepMarks,
                              alarmArmed, worker, driver, popup, audit>>
       ELSE IF DriverLive /\ worker.quietTicks = 2
       THEN /\ driver' = IdleDriver
            /\ stepAlarms' = 0
            /\ IF storedRun.active
               THEN \/ /\ WriteOffDeadRun(DriverHealthy)
                       /\ popup' = IF popup \in {"clip", "running"} THEN "open" ELSE popup
                       /\ worker' = [worker EXCEPT !.alarmPhase = "rescueQuery", !.quietTicks = 0]
                       /\ UNCHANGED <<alarmArmed, faults>>
                    \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
                       /\ popup' = IF popup = "clip" THEN "open" ELSE popup
                       /\ worker' = [worker EXCEPT !.pendingSettle = TRUE, !.quietTicks = 0]
                       /\ audit' = [ClearRunAudit(audit) EXCEPT !.rescuedHealthy = @ \/ DriverHealthy]
                       /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, alarmArmed>>
               ELSE /\ popup' = IF popup \in {"clip", "running"} THEN "open" ELSE popup
                    /\ worker' = [worker EXCEPT !.alarmPhase = IF HasAnySweep THEN "none" ELSE "clear",
                                                !.quietTicks = 0]
                    /\ alarmArmed' = HasAnySweep
                    /\ audit' = [ClearRunAudit(audit) EXCEPT !.rescuedHealthy = @ \/ DriverHealthy]
                    /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, faults>>
       ELSE IF DriverLive
       THEN /\ worker' = [worker EXCEPT !.quietTicks = @ + 1,
                                        !.alarmPhase = IF HasAnySweep THEN "sweepQuery" ELSE "none"]
            /\ stepAlarms' = IF DriverHealthy /\ stepAlarms = 0 THEN 1 ELSE stepAlarms
            /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks,
                           alarmArmed, driver, popup, faults, audit>>
       ELSE IF HasAnySweep
       THEN /\ worker' = [worker EXCEPT !.alarmPhase = "sweepQuery"]
            /\ UNCHANGED <<retryLocked, stepAlarms, tabs, storedRun, lastOutcome, sweepMarks,
                           alarmArmed, driver, popup, faults, audit>>
       ELSE /\ worker' = [worker EXCEPT !.alarmPhase = "clear"]
            /\ alarmArmed' = FALSE
            /\ UNCHANGED <<retryLocked, stepAlarms, tabs, storedRun, lastOutcome, sweepMarks,
                           driver, popup, faults, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, inFlightTab, inFlightSent, clipReplies, resweepMarks,
                   inbox, installWake, otherPresses, kills, stopPressed>>

RescueQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "rescueQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "rescueRemove",
                                !.sweepSnapshot = {t \in Tabs : SweepableTab(t)}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

RescueRemove ==
    /\ WorkerUp /\ worker.alarmPhase = "rescueRemove"
    /\ worker' = [worker EXCEPT !.alarmPhase = "none", !.sweepSnapshot = {}]
    /\ \/ /\ tabs' = ShutTabs(tabs, worker.sweepSnapshot)
          /\ ClearInFlightOn(worker.sweepSnapshot)
          /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
          /\ UNCHANGED faults
       \/ /\ SpendFault
          /\ UNCHANGED <<tabVars, audit>>
    /\ UNCHANGED <<worldVars, storageVars, driver, eventVars, kills, stopPressed>>

AlarmSweepQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepQuery"
    /\ worker' = [worker EXCEPT !.alarmPhase = "sweepRemove",
                                !.sweepSnapshot = {t \in Tabs : SweepableTab(t)}]
    /\ tabs' = RemarkTabs(RemarkTabs(tabs, "resweep", "resweeping"), "sweep", "sweeping")
    /\ sweepMarks' = IF "sweep" \in sweepMarks THEN (sweepMarks \ {"sweep"}) \cup {"sweeping"} ELSE sweepMarks
    /\ resweepMarks' = IF "resweep" \in resweepMarks THEN (resweepMarks \ {"resweep"}) \cup {"resweeping"} ELSE resweepMarks
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storedRun, lastOutcome,
                   alarmArmed, driver, eventVars, metaVars>>

AlarmSweepRemove ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepRemove"
    /\ \/ /\ LET shut == ShutTabs(tabs, worker.sweepSnapshot)
                 retired == RemarkTabs(shut, "resweeping", "retired")
                 promoted == RemarkTabs(retired, "sweeping", "resweep")
             IN /\ tabs' = promoted
                /\ sweepMarks' = sweepMarks \ {"sweeping"}
                /\ resweepMarks' = (resweepMarks \ {"resweeping"}) \cup (IF "sweeping" \in sweepMarks THEN {"resweep"} ELSE {})
                /\ worker' = [worker EXCEPT !.alarmPhase = "advance", !.sweepSnapshot = {}]
                /\ ClearInFlightOn(worker.sweepSnapshot)
                /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
                /\ UNCHANGED faults
       \/ /\ SpendFault
          /\ tabs' = RemarkTabs(RemarkTabs(tabs, "sweeping", "sweep"), "resweeping", "resweep")
          /\ sweepMarks' = IF "sweeping" \in sweepMarks THEN (sweepMarks \ {"sweeping"}) \cup {"sweep"} ELSE sweepMarks
          /\ resweepMarks' = IF "resweeping" \in resweepMarks THEN (resweepMarks \ {"resweeping"}) \cup {"resweep"} ELSE resweepMarks
          /\ worker' = [worker EXCEPT !.alarmPhase = "none", !.sweepSnapshot = {}]
          /\ UNCHANGED <<inFlightTab, inFlightSent, clipReplies, audit>>
    /\ UNCHANGED <<worldVars, storedRun, lastOutcome, alarmArmed, driver, eventVars, kills, stopPressed>>

AlarmSweepAdvance ==
    /\ WorkerUp /\ worker.alarmPhase = "advance"
    /\ IF ~DriverLive /\ ~storedRun.active /\ ~HasAnySweep /\ ~worker.pendingSettle
       THEN worker' = [worker EXCEPT !.alarmPhase = "clear"] /\ alarmArmed' = FALSE
       ELSE worker' = [worker EXCEPT !.alarmPhase = "none"] /\ UNCHANGED alarmArmed
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   driver, eventVars, metaVars>>

AlarmClear ==
    /\ WorkerUp /\ worker.alarmPhase = "clear"
    /\ worker' = [worker EXCEPT !.alarmPhase = "none"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

-----------------------------------------------------------------------------

HandleHello ==
    /\ WorkerReady /\ inbox.hello
    /\ inbox' = [inbox EXCEPT !.hello = FALSE]
    /\ IF worker.pendingSettle /\ storedRun.active
       THEN \/ /\ WriteOffWith(PendingSettleOutcome, FALSE, worker.pendingOutcome # "none")
               /\ worker' = [worker EXCEPT !.pendingSettle = FALSE,
                                           !.pendingOutcome = "none",
                                           !.alarmPhase = IF worker.alarmPhase = "none" THEN "rescueQuery" ELSE worker.alarmPhase,
                                           !.quietTicks = 0]
               /\ popup' = IF popup \in {"hello", "running"} THEN "open" ELSE popup
               /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                              tabIdsReset, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                              resweepMarks, alarmArmed, driver, alarmTick, installWake, otherPresses,
                              kills, faults, stopPressed>>
            \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
               /\ popup' = IF popup = "hello" THEN "noAnswer" ELSE popup
               /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver,
                              alarmTick, installWake, otherPresses, kills, stopPressed, audit>>
       ELSE /\ popup' = IF popup = "hello" THEN (IF storedRun.active THEN "running" ELSE "open") ELSE popup
            /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver,
                           alarmTick, installWake, otherPresses, metaVars>>

ClaimRun ==
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ alarmArmed' = TRUE
    /\ tabIdsReset' = FALSE
    /\ stepAlarms' = 0
    /\ inFlightTab' = 0
    /\ inFlightSent' = 0
    /\ clipReplies' = <<>>
    /\ audit' = [ClearRunAudit(audit) EXCEPT !.sawRefusal = FALSE, !.refusalWriteFailed = FALSE, !.stopPersisted = FALSE]

HandleClip ==
    /\ WorkerReady /\ inbox.clip > 0
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ IF DriverLive \/ storedRun.active
       THEN /\ storedRun.active /\ DriverLive
            /\ popup' = IF popup = "clip" THEN "running" ELSE popup
            /\ UNCHANGED <<tabIdsReset, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                           alarmArmed, driver, faults, audit>>
       ELSE IF retryLocked
       THEN /\ popup' = IF popup = "clip" THEN "open" ELSE popup
            /\ UNCHANGED <<tabIdsReset, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                           alarmArmed, driver, faults, audit>>
       ELSE \/ /\ ClaimRun
               /\ UNCHANGED <<popup, faults>>
            \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
               /\ popup' = IF popup = "clip" THEN "open" ELSE popup
               /\ UNCHANGED <<tabIdsReset, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                              alarmArmed, driver, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker,
                   alarmTick, installWake, otherPresses, kills, stopPressed>>

HandleStop ==
    /\ WorkerReady /\ inbox.stop
    /\ inbox' = [inbox EXCEPT !.stop = FALSE]
    /\ popup' = IF popup = "stop" THEN (IF storedRun.active THEN "running" ELSE "open") ELSE popup
    /\ IF DriverLive
       THEN /\ driver' = [driver EXCEPT !.stop = TRUE]
            /\ \/ /\ storedRun' = IF storedRun.active THEN [storedRun EXCEPT !.stop = TRUE] ELSE storedRun
                  /\ audit' = [audit EXCEPT !.stopDelivered = TRUE, !.stopPersisted = @ \/ storedRun.active]
                  /\ UNCHANGED faults
               \/ /\ "StorageFail" \notin DisabledScenarios /\ storedRun.active /\ SpendFault
                  /\ audit' = [audit EXCEPT !.stopDelivered = TRUE]
                  /\ UNCHANGED storedRun
       ELSE UNCHANGED <<driver, storedRun, faults, audit>>
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed,
                   worker, alarmTick, installWake, otherPresses, kills, stopPressed>>

-----------------------------------------------------------------------------

DecideOutcome(outcome, nextDriver) ==
    /\ driver' = [IdleDriver EXCEPT !.phase = "decide",
                                    !.outcome = outcome,
                                    !.tab = nextDriver.tab,
                                    !.signInCount = nextDriver.signInCount]
    /\ UNCHANGED storedRun

DecideBlocked(nextDriver) ==
    /\ driver' = [IdleDriver EXCEPT !.phase = "decide",
                                    !.outcome = "blocked",
                                    !.tab = nextDriver.tab,
                                    !.signInCount = nextDriver.signInCount]
    /\ \/ /\ storedRun' = IF storedRun.active THEN [storedRun EXCEPT !.outcome = "blocked"] ELSE storedRun
          /\ audit' = [audit EXCEPT !.sawRefusal = TRUE, !.refusalWriteFailed = FALSE]
          /\ UNCHANGED faults
       \/ /\ "StorageFail" \notin DisabledScenarios /\ storedRun.active /\ storedRun.outcome # "blocked" /\ SpendFault
          /\ UNCHANGED storedRun
          /\ audit' = [audit EXCEPT !.sawRefusal = TRUE, !.refusalWriteFailed = TRUE]

GoPhase(phase, nextDriver) ==
    /\ driver' = [nextDriver EXCEPT !.phase = phase]
    /\ UNCHANGED storedRun

UntilStop(phase, nextDriver) ==
    IF nextDriver.stop THEN DecideOutcome("stopped", nextDriver) ELSE GoPhase(phase, nextDriver)

DriverArm ==
    /\ DriverIn("arm")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ driver' = [driver EXCEPT !.phase = "record"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, eventVars, metaVars>>

DriverRecord ==
    /\ DriverIn("record")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ \/ /\ storedRun' = NewStoredRun(driver.stop)
          /\ popup' = IF popup \in {"clip", "open"} THEN "running" ELSE popup
          /\ audit' = [audit EXCEPT !.stopPersisted = @ \/ driver.stop]
          /\ IF driver.stop
             THEN driver' = [IdleDriver EXCEPT !.phase = "decide", !.outcome = "stopped"]
             ELSE driver' = [driver EXCEPT !.phase = "open"]
          /\ UNCHANGED faults
       \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
          /\ storedRun' = NoStoredRun
          /\ popup' = IF popup = "clip" THEN "open" ELSE popup
          /\ audit' = [ClearRunAudit(audit) EXCEPT !.stopPersisted = FALSE]
          /\ driver' = IF HasAnySweep THEN IdleDriver ELSE [IdleDriver EXCEPT !.phase = "clear"]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, inbox, alarmTick, installWake, otherPresses, kills, stopPressed>>

DriverOpen ==
    /\ DriverIn("open")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ \/ /\ FreeTabs # {}
          /\ LET chosen == CHOOSE t \in FreeTabs : \A other \in FreeTabs : t <= other
                 opened == [driver EXCEPT !.tab = chosen, !.signInCount = @ + 1]
             IN /\ tabs' = [tabs EXCEPT ![chosen] = NewRunTab]
                /\ UntilStop("keep", opened)
          /\ UNCHANGED faults
       \/ /\ SpendFault
          /\ DecideOutcome("interrupted", driver)
          /\ UNCHANGED tabs
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, inFlightTab, inFlightSent, clipReplies, lastOutcome,
                   sweepMarks, resweepMarks, alarmArmed, eventVars, kills, stopPressed, audit>>

DriverKeep ==
    /\ DriverIn("keep")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ \/ /\ tabs[driver.tab].loc = "none" /\ DecideOutcome("tabClosed", driver) /\ UNCHANGED faults
       \/ /\ tabs[driver.tab].loc # "none" /\ SpendFault /\ DecideOutcome("interrupted", driver)
       \/ /\ tabs[driver.tab].loc # "none" /\ UntilStop("poll", driver) /\ UNCHANGED faults
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed, audit>>

DriverPoll ==
    /\ DriverIn("poll")
    /\ LET loc == tabs[driver.tab].loc IN
       /\ loc \notin {"signin", "connect"} \/ driver.stop \/ ~online
       /\ worker' = ResetQuiet /\ stepAlarms' = 0
       /\ \/ /\ loc # "none" /\ SpendFault /\ DecideOutcome("interrupted", driver) /\ UNCHANGED audit
          \/ /\ IF loc = "none"
                THEN DecideOutcome("tabClosed", driver) /\ UNCHANGED <<faults, audit>>
                ELSE IF ~online
                THEN DecideOutcome("interrupted", driver) /\ UNCHANGED <<faults, audit>>
                ELSE IF loc = "coupons"
                THEN UntilStop("context", driver) /\ UNCHANGED <<faults, audit>>
                ELSE IF loc = "otherKroger"
                THEN DecideBlocked(driver)
                ELSE IF loc \in {"login", "away"}
                THEN GoPhase("access", driver) /\ UNCHANGED <<faults, audit>>
                ELSE IF loc \in {"refused", "errorPage"}
                THEN GoPhase("probe", driver) /\ UNCHANGED <<faults, audit>>
                ELSE DecideOutcome("stopped", driver) /\ UNCHANGED <<faults, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed>>

DriverProbe ==
    /\ DriverIn("probe")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ LET loc == tabs[driver.tab].loc IN
       \/ /\ loc \notin {"none", "errorPage"} /\ SpendFault
          /\ DecideOutcome("interrupted", driver) /\ UNCHANGED audit
       \/ /\ IF loc = "none" THEN DecideOutcome("tabClosed", driver) /\ UNCHANGED <<faults, audit>>
             ELSE IF loc = "errorPage" THEN DecideOutcome("interrupted", driver) /\ UNCHANGED <<faults, audit>>
             ELSE IF loc = "refused" THEN DecideBlocked(driver)
             ELSE UntilStop("poll", driver) /\ UNCHANGED <<faults, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed>>

DriverDeadline ==
    /\ DriverIn("poll") /\ online /\ ~driver.stop
    /\ tabs[driver.tab].loc \in {"signin", "connect"}
    /\ tabs[driver.tab].frozen
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ DecideOutcome("interrupted", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, metaVars>>

DriverAccess ==
    /\ DriverIn("access")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ \/ /\ SpendFault /\ DecideOutcome("interrupted", driver)
       \/ /\ DecideOutcome("needsSignIn", driver) /\ UNCHANGED faults
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed, audit>>

DriverContext ==
    /\ DriverIn("context")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ LET err == ReadRequestOutcome(driver.tab) IN
       IF err = "blocked"
       THEN DecideBlocked(driver)
       ELSE /\ UNCHANGED <<faults, audit>>
            /\ IF err # "none"
               THEN DecideOutcome(err, driver)
               ELSE IF kroger = "noStore"
               THEN IF ~driver.contextRetried
                    THEN GoPhase("context", [driver EXCEPT !.contextRetried = TRUE])
                    ELSE DecideOutcome("noContext", driver)
               ELSE LET pages == IF "MultiPage" \notin DisabledScenarios /\ Coupons > 1 THEN 2 ELSE 1
                    IN UntilStop("list", [driver EXCEPT !.contextRetried = FALSE, !.pagesLeft = pages])
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed>>

DriverList ==
    /\ DriverIn("list")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ LET err == ReadRequestOutcome(driver.tab) IN
       IF err = "blocked"
       THEN DecideBlocked(driver)
       ELSE /\ UNCHANGED <<faults, audit>>
            /\ IF err # "none"
               THEN DecideOutcome(err, driver)
               ELSE IF driver.stop
               THEN DecideOutcome("stopped", driver)
               ELSE IF driver.pagesLeft > 1
               THEN GoPhase("list", [driver EXCEPT !.pagesLeft = @ - 1])
               ELSE IF unclippedLeft = 0
               THEN DecideOutcome("nothingToClip", driver)
               ELSE GoPhase("clip", [driver EXCEPT !.remaining = unclippedLeft,
                                                   !.pagesLeft = 0,
                                                   !.cardChanged = FALSE,
                                                   !.refusedStreak = 0,
                                                   !.pendingHalt = "none"])
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed>>

DriverLaunchClip ==
    /\ DriverIn("clip")
    /\ driver.remaining > 0
    /\ inFlightSent + Len(clipReplies) < MaxInFlight
    /\ ~driver.stop
    /\ driver.pendingHalt = "none"
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ \/ /\ inFlightTab' = driver.tab
          /\ inFlightSent' = inFlightSent + 1
          /\ driver' = [driver EXCEPT !.remaining = @ - 1]
          /\ UNCHANGED <<faults, audit>>
       \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
          /\ driver' = [driver EXCEPT !.pendingHalt = MergeHalt(@, "interrupted")]
          /\ audit' = [audit EXCEPT !.haltSeen = TRUE]
          /\ UNCHANGED <<inFlightTab, inFlightSent>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, clipReplies, storageVars, eventVars,
                   kills, stopPressed>>

PersistAfterClip(nextDriver, nextAudit) ==
    IF nextDriver.pendingHalt = "blocked" /\ storedRun.active /\ storedRun.outcome # "blocked"
    THEN \/ /\ storedRun' = [storedRun EXCEPT !.outcome = "blocked"]
            /\ driver' = nextDriver
            /\ audit' = [nextAudit EXCEPT !.refusalWriteFailed = FALSE]
            /\ UNCHANGED faults
         \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
            /\ UNCHANGED storedRun
            /\ driver' = nextDriver
            /\ audit' = [nextAudit EXCEPT !.refusalWriteFailed = TRUE]
    ELSE IF nextDriver.pendingHalt = "none" /\ ~nextDriver.stop
    THEN \/ /\ driver' = nextDriver
            /\ audit' = nextAudit
            /\ UNCHANGED <<storedRun, faults>>
         \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
            /\ driver' = [nextDriver EXCEPT !.pendingHalt = "interrupted"]
            /\ audit' = [nextAudit EXCEPT !.haltSeen = TRUE]
            /\ UNCHANGED storedRun
    ELSE /\ driver' = nextDriver
         /\ audit' = nextAudit
         /\ UNCHANGED <<storedRun, faults>>

DriverReceiveClip ==
    /\ DriverIn("clip")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ \/ /\ Len(clipReplies) > 0
          /\ LET reply == Head(clipReplies)
                 rest == Tail(clipReplies)
             IN /\ clipReplies' = rest
                /\ inFlightTab' = IF inFlightSent = 0 /\ Len(rest) = 0 THEN 0 ELSE inFlightTab
                /\ CASE reply \in {"clipped", "alreadyClipped"} ->
                          PersistAfterClip(
                            [driver EXCEPT !.cardChanged = TRUE, !.refusedStreak = 0],
                            [audit EXCEPT !.refusedSeq = 0]
                          )
                     [] reply = "unavailable" ->
                          PersistAfterClip(
                            [driver EXCEPT !.refusedStreak = 0],
                            [audit EXCEPT !.refusedSeq = 0]
                          )
                     [] reply = "refused" ->
                          LET nextStreak == IF driver.refusedStreak < RefuseLimit THEN driver.refusedStreak + 1 ELSE RefuseLimit
                              nextSeq == IF audit.refusedSeq < RefuseLimit THEN audit.refusedSeq + 1 ELSE RefuseLimit
                          IN PersistAfterClip(
                               [driver EXCEPT !.refusedStreak = nextStreak,
                                              !.pendingHalt = IF nextStreak = RefuseLimit
                                                              THEN MergeHalt(@, "failing")
                                                              ELSE @],
                               [audit EXCEPT !.refusedSeq = nextSeq,
                                             !.haltSeen = @ \/ nextSeq = RefuseLimit]
                             )
                     [] reply = "blocked" ->
                          PersistAfterClip(
                            [driver EXCEPT !.pendingHalt = MergeHalt(@, "blocked")],
                            [audit EXCEPT !.sawRefusal = TRUE, !.haltSeen = TRUE]
                          )
                     [] OTHER ->
                          PersistAfterClip(
                            [driver EXCEPT !.pendingHalt = MergeHalt(@, ReplyToOutcome[reply])],
                            [audit EXCEPT !.haltSeen = TRUE]
                          )
          /\ UNCHANGED inFlightSent
       \/ /\ Len(clipReplies) = 0 /\ inFlightSent > 0
          /\ ReadTransport(driver.tab) # "none"
          /\ inFlightSent' = inFlightSent - 1
          /\ inFlightTab' = IF inFlightSent - 1 = 0 THEN 0 ELSE inFlightTab
          /\ PersistAfterClip(
               [driver EXCEPT !.pendingHalt = MergeHalt(@, ReadTransport(driver.tab))],
               [audit EXCEPT !.haltSeen = TRUE]
             )
          /\ UNCHANGED clipReplies
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabs, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed>>

DriverClipDone ==
    /\ DriverIn("clip")
    /\ inFlightSent = 0 /\ Len(clipReplies) = 0
    /\ driver.pendingHalt # "none" \/ driver.stop \/ driver.remaining = 0
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ IF driver.pendingHalt # "none"
       THEN DecideOutcome(driver.pendingHalt, driver)
       ELSE IF driver.stop
       THEN DecideOutcome("stopped", driver)
       ELSE IF driver.cardChanged
       THEN GoPhase("totals", [IdleDriver EXCEPT !.tab = driver.tab, !.signInCount = driver.signInCount])
       ELSE DecideOutcome("done", driver)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, metaVars>>

DriverTotals ==
    /\ DriverIn("totals")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ LET err == ReadRequestOutcome(driver.tab) IN
       IF err = "blocked"
       THEN DecideBlocked(driver)
       ELSE DecideOutcome("done", driver) /\ UNCHANGED <<faults, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, stopPressed>>

DriverDecide ==
    /\ DriverIn("decide")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ IF driver.tab # 0 /\ driver.outcome # "tabClosed"
       THEN driver' = [driver EXCEPT !.phase = "close"]
       ELSE driver' = [IdleDriver EXCEPT !.phase = "settle", !.outcome = driver.outcome, !.closeFailed = FALSE]
    /\ \/ /\ storedRun' = IF storedRun.active THEN [storedRun EXCEPT !.outcome = driver.outcome] ELSE storedRun
          /\ audit' = IF driver.outcome = "blocked" THEN [audit EXCEPT !.refusalWriteFailed = FALSE] ELSE audit
          /\ UNCHANGED faults
       \/ /\ "StorageFail" \notin DisabledScenarios /\ storedRun.active /\ storedRun.outcome # driver.outcome /\ SpendFault
          /\ UNCHANGED storedRun
          /\ audit' = IF driver.outcome = "blocked" THEN [audit EXCEPT !.refusalWriteFailed = TRUE] ELSE audit
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed,
                   eventVars, kills, stopPressed>>

DriverClose ==
    /\ DriverIn("close")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ LET t == driver.tab IN
       \/ /\ UNCHANGED faults
          /\ tabs' = ShutTabs(tabs, {t})
          /\ ClearInFlightOn({t})
          /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab({t})]
          /\ driver' = [IdleDriver EXCEPT !.phase = "settle", !.outcome = driver.outcome, !.closeFailed = FALSE]
       \/ /\ tabs[t].loc # "none" /\ SpendFault
          /\ driver' = [IdleDriver EXCEPT !.phase = "settle", !.outcome = driver.outcome, !.closeFailed = TRUE]
          /\ UNCHANGED <<tabVars, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, storageVars, eventVars, kills, stopPressed>>

DriverSettle ==
    /\ DriverIn("settle")
    /\ stepAlarms' = 0
    /\ \/ /\ UNCHANGED faults
          /\ worker' = ResetQuiet
          /\ storedRun' = NoStoredRun
          /\ lastOutcome' = driver.outcome
          /\ retryLocked' = (driver.outcome = "blocked")
          /\ sweepMarks' = IF driver.closeFailed THEN sweepMarks \cup {"sweep"} ELSE sweepMarks
          /\ tabs' = RemarkTabs(tabs, "current", IF driver.closeFailed THEN "sweep" ELSE "retired")
          /\ popup' = IF popup = "running" THEN "open" ELSE popup
          /\ audit' = [ClearRunAudit(audit) EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome),
                                                   !.sawRefusal = FALSE,
                                                   !.refusalWriteFailed = FALSE,
                                                   !.stopPersisted = FALSE,
                                                   !.blockedCooldown = @ \/ audit.sawRefusal]
          /\ IF ~driver.closeFailed /\ ~HasAnySweep
             THEN driver' = [IdleDriver EXCEPT !.phase = "clear"]
             ELSE driver' = IdleDriver
       \/ /\ "StorageFail" \notin DisabledScenarios /\ SpendFault
          /\ worker' = [ResetQuiet EXCEPT !.pendingSettle = TRUE, !.pendingOutcome = driver.outcome]
          /\ driver' = IdleDriver
          /\ audit' = ClearRunAudit(audit)
          /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, popup>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, inFlightTab, inFlightSent, clipReplies, resweepMarks,
                   alarmArmed, inbox, alarmTick, installWake, otherPresses, kills, stopPressed>>

DriverClear ==
    /\ DriverIn("clear")
    /\ worker' = ResetQuiet /\ stepAlarms' = 0
    /\ alarmArmed' = IF HasAnySweep THEN alarmArmed ELSE FALSE
    /\ driver' = IdleDriver
    /\ audit' = ClearRunAudit(audit)
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storedRun, lastOutcome, sweepMarks,
                   resweepMarks, eventVars, kills, faults, stopPressed>>

DriverCrash ==
    /\ WorkerUp /\ DriverHealthy /\ SpendFault
    /\ driver' = [driver EXCEPT !.phase = "crashed"]
    /\ stepAlarms' = 0
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, worker, eventVars,
                   kills, stopPressed, audit>>

-----------------------------------------------------------------------------

ConnectRedirectOverdue ==
    \E t \in Tabs : tabs[t].loc = "connect" /\ ~tabs[t].frozen /\ online /\ tabs[t].connectTicks >= 1

AlarmFire ==
    /\ alarmArmed /\ ~alarmTick /\ browser = "open" /\ extension = "on"
    /\ worker.alarmPhase = "none"
    /\ ~ConnectRedirectOverdue
    /\ ~(DriverLive /\ DriverHealthy /\ stepAlarms = 2)
    /\ alarmTick' = TRUE
    /\ stepAlarms' = IF DriverLive /\ DriverHealthy THEN stepAlarms + 1 ELSE stepAlarms
    /\ tabs' = [t \in Tabs |->
                  IF tabs[t].loc = "connect" /\ ~tabs[t].frozen /\ online
                  THEN [tabs[t] EXCEPT !.connectTicks = 1]
                  ELSE tabs[t]]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, inFlightTab, inFlightSent, clipReplies,
                   storageVars, worker, driver, popup, inbox, installWake, otherPresses, metaVars>>

PopupOpen ==
    /\ "Popup" \notin DisabledScenarios
    /\ popup = "closed" /\ browser = "open" /\ extension = "on"
    /\ popup' = "hello" /\ inbox' = [inbox EXCEPT !.hello = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, metaVars>>

PopupClose ==
    /\ "Popup" \notin DisabledScenarios
    /\ popup \in {"open", "running", "noAnswer"}
    /\ popup' = "closed"
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, inbox, alarmTick, installWake, otherPresses, metaVars>>

PressClip ==
    /\ "Popup" \notin DisabledScenarios
    /\ popup = "open" /\ ~storedRun.active /\ online /\ inbox.clip < 2
    /\ popup' = "clip"
    /\ inbox' = [inbox EXCEPT !.clip = @ + 1]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, metaVars>>

PressOther ==
    /\ "Popup" \notin DisabledScenarios
    /\ otherPresses < MaxPresses - 1 /\ browser = "open" /\ extension = "on" /\ online /\ inbox.clip < 2
    /\ otherPresses' = otherPresses + 1
    /\ inbox' = [inbox EXCEPT !.clip = @ + 1]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, popup, alarmTick, installWake, metaVars>>

RetryPress ==
    /\ popup \in {"closed", "open", "noAnswer"} /\ browser = "open" /\ extension = "on" /\ online
    /\ ~storedRun.active /\ ~DriverLive /\ ~retryLocked
    /\ lastOutcome \in RetryableOutcomes \cup {"none"} /\ inbox.clip = 0
    /\ popup' = "clip"
    /\ inbox' = [inbox EXCEPT !.clip = 1]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, metaVars>>

PressStop ==
    /\ "Stop" \notin DisabledScenarios
    /\ popup = "running" /\ storedRun.active /\ ~storedRun.stop /\ ~inbox.stop /\ ~stopPressed
    /\ stopPressed' = TRUE
    /\ popup' = "stop" /\ inbox' = [inbox EXCEPT !.stop = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses,
                   kills, faults, audit>>

PopupOrphaned ==
    \/ ~worker.up
    \/ (popup = "clip" /\ inbox.clip = 0 /\ ~DriverLive)
    \/ (popup = "stop" /\ ~inbox.stop)
    \/ (popup = "hello" /\ ~inbox.hello)

PopupTimeout ==
    /\ "PopupTimeout" \notin DisabledScenarios
    /\ popup \in PopupWaiting
    /\ (PopupOrphaned \/ "SpuriousTimeout" \notin DisabledScenarios)
    /\ popup' = "noAnswer"
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, inbox, alarmTick, installWake, otherPresses, metaVars>>

-----------------------------------------------------------------------------

FreezeTab(t) ==
    /\ "Freeze" \notin DisabledScenarios
    /\ tabs[t].owner = "extension" /\ tabs[t].loc \in {"signin", "coupons"} /\ ~tabs[t].frozen /\ SpendFault
    /\ tabs' = [tabs EXCEPT ![t].frozen = TRUE]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver,
                   eventVars, kills, stopPressed, audit>>

ThawTab(t) ==
    /\ tabs[t].frozen
    /\ tabs' = [tabs EXCEPT ![t].frozen = FALSE]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

UserClosesTab(t) ==
    /\ tabs[t].loc # "none" /\ browser = "open"
    /\ IF tabs[t].owner = "user" THEN UNCHANGED faults ELSE SpendFault
    /\ tabs' = [tabs EXCEPT ![t] = EmptyTab]
    /\ ClearInFlightOn({t})
    /\ UNCHANGED <<worldVars, storageVars, worker, driver, eventVars, kills, stopPressed, audit>>

TabNavigatesAway(t) ==
    /\ "TabAway" \notin DisabledScenarios
    /\ tabs[t].owner = "extension" /\ tabs[t].loc = "coupons" /\ SpendFault
    /\ tabs' = [tabs EXCEPT ![t].loc = "away", ![t].connectTicks = 0]
    /\ ClearInFlightOn({t})
    /\ UNCHANGED <<worldVars, storageVars, worker, driver, eventVars, kills, stopPressed, audit>>

GoOffline ==
    /\ online /\ SpendFault /\ online' = FALSE
    /\ tabs' = [t \in Tabs |->
                  IF tabs[t].loc = "connect"
                  THEN [tabs[t] EXCEPT !.loc = "away", !.connectTicks = 0]
                  ELSE tabs[t]]
    /\ UNCHANGED <<browser, extension, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                   storageVars, worker, driver, eventVars, kills, stopPressed, audit>>

GoOnline ==
    /\ ~online /\ online' = TRUE
    /\ UNCHANGED <<browser, extension, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver, eventVars, metaVars>>

KrogerChanges(nextState) ==
    /\ "Kroger" \notin DisabledScenarios
    /\ DriverLive \/ inbox.clip > 0
    /\ kroger = "ok" /\ SpendFault /\ kroger' = nextState
    /\ UNCHANGED <<browser, extension, online, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver,
                   eventVars, kills, stopPressed, audit>>

KrogerRecovers ==
    /\ kroger # "ok" /\ kroger' = "ok"
    /\ UNCHANGED <<browser, extension, online, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver, eventVars, metaVars>>

SessionLapses(nextSession) ==
    /\ "Session" \notin DisabledScenarios
    /\ session = "in" /\ SpendFault /\ session' = nextSession
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver,
                   eventVars, kills, stopPressed, audit>>

UserSignsIn ==
    /\ session = "out" /\ browser = "open" /\ session' = "in"
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver, eventVars, metaVars>>

RetryLockExpires ==
    /\ retryLocked \/ audit.blockedCooldown
    /\ retryLocked' = FALSE
    /\ audit' = [audit EXCEPT !.blockedCooldown = FALSE]
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, stepAlarms, tabVars, storageVars, worker, driver, eventVars,
                   kills, faults, stopPressed>>

SignInLands(t) ==
    /\ tabs[t].loc = "signin" /\ ~tabs[t].frozen /\ online /\ browser = "open"
    /\ IF kroger = "refusing"
       THEN \E dest \in {"refused", "otherKroger"} :
              /\ tabs' = [tabs EXCEPT ![t].loc = dest, ![t].connectTicks = 0]
              /\ UNCHANGED session
       ELSE IF session = "out"
       THEN /\ tabs' = [tabs EXCEPT ![t].loc = "login", ![t].connectTicks = 0]
            /\ UNCHANGED session
       ELSE /\ tabs' = [tabs EXCEPT ![t].loc = "connect",
                                    ![t].connectTicks = IF alarmTick \/ worker.alarmPhase = "sweepQuery" THEN 1 ELSE 0]
            /\ session' = IF session = "lapsed" THEN "in" ELSE session
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                   storageVars, worker, driver, eventVars, metaVars>>

SignInLoadFails(t) ==
    /\ "LoadFail" \notin DisabledScenarios
    /\ tabs[t].owner = "extension" /\ tabs[t].loc = "signin" /\ ~tabs[t].frozen /\ online /\ SpendFault
    /\ tabs' = [tabs EXCEPT ![t].loc = "errorPage", ![t].connectTicks = 0]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver,
                   eventVars, kills, stopPressed, audit>>

ErrorPageReloads(t) ==
    /\ tabs[t].loc = "errorPage" /\ online /\ browser = "open"
    /\ tabs' = [tabs EXCEPT ![t].loc = "signin", ![t].connectTicks = 0]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

ConnectAuthLands(t) ==
    /\ tabs[t].loc = "connect" /\ ~tabs[t].frozen /\ online /\ browser = "open"
    /\ tabs' = [tabs EXCEPT ![t].loc = "coupons", ![t].connectTicks = 0]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

ClipLands ==
    /\ inFlightSent > 0 /\ inFlightTab # 0 /\ browser = "open" /\ online
    /\ tabs[inFlightTab].loc = "coupons" /\ ~tabs[inFlightTab].frozen
    /\ inFlightSent' = inFlightSent - 1
    /\ IF kroger = "refusing"
       THEN clipReplies' = Append(clipReplies, "blocked") /\ UNCHANGED <<unclippedLeft, refusedCount, faults>>
       ELSE IF session # "in"
       THEN clipReplies' = Append(clipReplies, "signedOut") /\ UNCHANGED <<unclippedLeft, refusedCount, faults>>
       ELSE IF kroger = "failing"
       THEN clipReplies' = Append(clipReplies, "failing") /\ UNCHANGED <<unclippedLeft, refusedCount, faults>>
       ELSE IF kroger = "changed"
       THEN clipReplies' = Append(clipReplies, "outdated") /\ UNCHANGED <<unclippedLeft, refusedCount, faults>>
       ELSE IF kroger = "full"
       THEN clipReplies' = Append(clipReplies, "cardFull") /\ UNCHANGED <<unclippedLeft, refusedCount, faults>>
       ELSE \/ /\ clipReplies' = Append(clipReplies, "clipped")
               /\ unclippedLeft' = IF unclippedLeft > 0 THEN unclippedLeft - 1 ELSE 0
               /\ UNCHANGED <<refusedCount, faults>>
            \/ /\ "Kroger" \notin DisabledScenarios /\ SpendFault
               /\ \/ /\ \E reply \in {"alreadyClipped", "unavailable"} :
                          /\ clipReplies' = Append(clipReplies, reply)
                          /\ unclippedLeft' = IF unclippedLeft > 0 THEN unclippedLeft - 1 ELSE 0
                          /\ UNCHANGED refusedCount
                  \/ /\ clipReplies' = Append(clipReplies, "refused")
                     /\ refusedCount' = IF refusedCount < unclippedLeft THEN refusedCount + 1 ELSE refusedCount
                     /\ UNCHANGED unclippedLeft
    /\ UNCHANGED <<browser, extension, online, kroger, session, tabIdsReset, retryLocked, stepAlarms,
                   tabs, inFlightTab, storageVars, worker, driver, eventVars, kills, stopPressed, audit>>

ResidualUserSignIn(t) ==
    /\ "UserTabs" \notin DisabledScenarios
    /\ tabs[t].owner = "extension" /\ tabs[t].loc = "login" /\ browser = "open"
    /\ ~(DriverLive /\ driver.tab = t) /\ t \notin worker.sweepSnapshot
    /\ tabs' = [tabs EXCEPT ![t] = [@ EXCEPT !.loc = "coupons", !.owner = "user", !.active = TRUE]]
    /\ session' = "in"
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, inFlightTab, inFlightSent, clipReplies,
                   storageVars, worker, driver, eventVars, metaVars>>

UserOpensTab(t) ==
    /\ "UserTabs" \notin DisabledScenarios
    /\ browser = "open" /\ t \in FreeTabs /\ Cardinality(FreeTabs) >= 2
    /\ t = CHOOSE x \in FreeTabs : \A y \in FreeTabs : x <= y
    /\ ~\E other \in Tabs : tabs[other].owner = "user"
    /\ tabs' = [tabs EXCEPT ![t] = [loc |-> "coupons", mark |-> "retired", owner |-> "user",
                                    active |-> TRUE, frozen |-> FALSE, connectTicks |-> 0]]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

UserLeavesTab(t) ==
    /\ tabs[t].owner = "user" /\ tabs[t].active /\ tabs[t].mark \in {"none", "retired"}
    /\ tabs' = [tabs EXCEPT ![t].active = FALSE]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

KillWorker ==
    /\ worker.up /\ kills < MaxKills
    /\ kills' = kills + 1
    /\ WorkerMemoryLost
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, popup, installWake, otherPresses,
                   faults, stopPressed>>

ReloadExtension ==
    /\ "Lifecycle" \notin DisabledScenarios
    /\ extension = "on" /\ SpendFault
    /\ WorkerMemoryLost /\ alarmArmed' = FALSE /\ installWake' = TRUE /\ popup' = "closed"
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   otherPresses, kills, stopPressed>>

DisableExtension ==
    /\ "Lifecycle" \notin DisabledScenarios
    /\ extension = "on" /\ SpendFault
    /\ extension' = "off" /\ WorkerMemoryLost /\ popup' = "closed"
    /\ UNCHANGED <<browser, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, tabVars, storageVars, installWake, otherPresses,
                   kills, stopPressed>>

EnableExtension ==
    /\ extension = "off" /\ extension' = "on"
    /\ UNCHANGED <<browser, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver, eventVars, metaVars>>

BrowserClose ==
    /\ "Lifecycle" \notin DisabledScenarios
    /\ browser = "open" /\ SpendFault
    /\ browser' = "closed" /\ WorkerMemoryLost /\ popup' = "closed" /\ tabIdsReset' = TRUE
    /\ \E keep \in SUBSET {t \in Tabs : tabs[t].loc \notin {"none", "connect"}} :
         tabs' = [t \in Tabs |-> IF t \in keep THEN [tabs[t] EXCEPT !.frozen = FALSE, !.connectTicks = 0] ELSE EmptyTab]
    /\ inFlightTab' = 0 /\ inFlightSent' = 0 /\ clipReplies' = <<>>
    /\ UNCHANGED <<extension, online, kroger, session, unclippedLeft, refusedCount, retryLocked,
                   storageVars, installWake, otherPresses, kills, stopPressed>>

BrowserOpen ==
    /\ browser = "closed" /\ browser' = "open"
    /\ UNCHANGED <<extension, online, kroger, session, unclippedLeft, refusedCount,
                   tabIdsReset, retryLocked, stepAlarms, tabVars, storageVars, worker, driver, eventVars, metaVars>>

-----------------------------------------------------------------------------

ReconcileActions ==
    \/ ReconcileGet \/ ReconcileArm \/ ReconcileQuery \/ ReconcileRemove

AlarmActions ==
    \/ OnAlarm \/ RescueQuery \/ RescueRemove
    \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear

HandlerActions ==
    \/ HandleHello \/ HandleClip \/ HandleStop

DriverActions ==
    \/ DriverArm \/ DriverRecord \/ DriverOpen \/ DriverKeep \/ DriverPoll \/ DriverProbe
    \/ DriverDeadline \/ DriverAccess \/ DriverContext \/ DriverList
    \/ DriverLaunchClip \/ DriverReceiveClip \/ DriverClipDone \/ DriverTotals
    \/ DriverDecide \/ DriverClose \/ DriverSettle \/ DriverClear

PopupActions ==
    \/ PopupOpen \/ PopupClose \/ PressClip \/ PressOther \/ RetryPress \/ PressStop \/ PopupTimeout

WorldActions ==
    \/ \E t \in Tabs :
         FreezeTab(t) \/ ThawTab(t) \/ UserClosesTab(t) \/ TabNavigatesAway(t)
         \/ SignInLands(t) \/ SignInLoadFails(t) \/ ErrorPageReloads(t) \/ ConnectAuthLands(t)
         \/ ResidualUserSignIn(t) \/ UserOpensTab(t) \/ UserLeavesTab(t)
    \/ GoOffline \/ GoOnline
    \/ \E nextState \in KrogerStates \ {"ok"} : KrogerChanges(nextState)
    \/ KrogerRecovers
    \/ \E nextSession \in {"lapsed", "out"} : SessionLapses(nextSession)
    \/ UserSignsIn \/ RetryLockExpires \/ ClipLands

LifecycleActions ==
    \/ KillWorker \/ ReloadExtension \/ DisableExtension \/ EnableExtension \/ BrowserClose \/ BrowserOpen

Next ==
    \/ WakeWorker \/ ReconcileActions \/ AlarmActions \/ IdleStop \/ HandlerActions
    \/ DriverActions \/ DriverCrash
    \/ AlarmFire \/ PopupActions \/ WorldActions \/ LifecycleActions

BaseFairness ==
    /\ WF_vars(WakeWorker)
    /\ WF_vars(ReconcileActions)
    /\ WF_vars(AlarmActions)
    /\ WF_vars(HandlerActions)
    /\ WF_vars(DriverActions)
    /\ WF_vars(AlarmFire)
    /\ WF_vars(GoOnline)
    /\ WF_vars(KrogerRecovers)
    /\ WF_vars(RetryLockExpires)
    /\ WF_vars(BrowserOpen)
    /\ WF_vars(ClipLands)
    /\ \A t \in Tabs : SF_vars(SignInLands(t)) /\ WF_vars(ConnectAuthLands(t))
    /\ SF_vars(RetryPress)

Fairness == BaseFairness /\ WF_vars(PopupTimeout)

Spec == Init /\ [][Next]_vars /\ Fairness

HealthySpec == Init /\ [][Next]_vars /\ BaseFairness

-----------------------------------------------------------------------------

LeftoverTab(t) == tabs[t].owner = "extension" /\ tabs[t].loc \notin {"none", "login", "away", "otherKroger"}

OpenHasFreeTab == DriverIn("open") => FreeTabs # {}

OneRunTab == Cardinality({t \in Tabs : tabs[t].owner = "extension" /\ tabs[t].mark = "current"}) <= 1

NoTabOutlivesRun == (WorkerIdle /\ ~storedRun.active /\ ~HasAnySweep) => \A t \in Tabs : ~LeftoverTab(t)

NeverClosesUsersTab == ~audit.closedUserTab

OneSignInPerRun == driver.signInCount <= 1

RefusalIsShown == ~audit.hidRefusal

BlockedMeansRefused == (storedRun.outcome = "blocked" \/ driver.outcome = "blocked") => audit.sawRefusal

RecordMeansRun == WorkerIdle => ~storedRun.active

QuietWhenIdle == (WorkerIdle /\ ~storedRun.active /\ ~HasAnySweep) => ~alarmArmed

WatchdogOnlyForCrashes == ~audit.rescuedHealthy

BoundedInFlight == inFlightSent + Len(clipReplies) <= MaxInFlight

NoAutomaticRun == [][(~DriverLive /\ DriverLive') => inbox.clip > 0]_vars

NoClipLaunchedAfterStop == [][audit.stopDelivered => inFlightSent' <= inFlightSent]_vars

StopSurvivesKill ==
    [][(storedRun.active /\ ~storedRun'.active /\ ~DriverHealthy /\ worker.pendingOutcome = "none" /\ storedRun.outcome = "none" /\ audit.stopPersisted)
       => lastOutcome' = "stopped"]_vars

NoClipLaunchedAfterHalt == [][audit.haltSeen => inFlightSent' <= inFlightSent]_vars

RetryLockRespected == [][audit.blockedCooldown => (~DriverLive => ~DriverLive')]_vars

ClaimLeavesTrace == [][(popup = "clip" /\ popup' = "running") => storedRun'.active]_vars

NoDeadRunOnOpen == [][(popup = "hello" /\ popup' \in {"open", "running"}) => ~(storedRun'.active /\ ~DriverLive')]_vars

EveryRunEnds ==
    /\ storedRun.active ~> ((~storedRun.active /\ ~DriverLive /\ lastOutcome # "none") \/ extension = "off")
    /\ DriverLive ~> (~DriverLive \/ extension = "off")

TabsGetClosed == \A t \in Tabs : LeftoverTab(t) ~> (~LeftoverTab(t) \/ extension = "off")

EventuallyClipped ==
    <>[](\/ unclippedLeft <= refusedCount
         \/ lastOutcome \in {"stopped", "outdated"}
         \/ (lastOutcome = "needsSignIn" /\ session = "out")
         \/ extension = "off")

PopupAlwaysSettles == (popup \in PopupWaiting) ~> (popup \notin PopupWaiting)

HealthyWorkerAnswers ==
    (popup \in PopupWaiting /\ browser = "open" /\ extension = "on")
    ~> (popup \in {"open", "running", "closed"} \/ browser = "closed" \/ extension = "off")

GoesQuiet == (~storedRun.active /\ ~DriverLive) ~> (~alarmArmed \/ storedRun.active \/ DriverLive \/ extension = "off")

=============================================================================
