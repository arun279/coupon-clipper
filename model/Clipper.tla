------------------------------- MODULE Clipper -------------------------------
EXTENDS Types

Init ==
    /\ browser = "open"
    /\ extension = "on"
    /\ online = TRUE
    /\ kroger = "ok"
    /\ session \in {"in", "lapsed"}
    /\ unclippedLeft = Coupons
    /\ tabIdsReset = FALSE
    /\ retryLocked = FALSE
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
    /\ audit = CleanAudit

WorkerUp == worker.up /\ browser = "open" /\ extension = "on"
WorkerReady == WorkerUp /\ worker.reconcilePhase = "ready"
DriverLive == driver.phase # "none"
DriverIn(phase) == WorkerUp /\ driver.phase = phase
HasAnySweep == sweepMarks # {} \/ resweepMarks # {}
WorkerIdle == WorkerReady /\ worker.alarmPhase = "none" /\ ~DriverLive /\ ~alarmTick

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

WorkerMemoryLost ==
    /\ worker' = IdleWorker
    /\ driver' = IdleDriver
    /\ inbox' = EmptyInbox
    /\ alarmTick' = FALSE

ResetQuiet == [worker EXCEPT !.quietTicks = 0]

-----------------------------------------------------------------------------

WakeWorker ==
    /\ ~worker.up /\ browser = "open" /\ extension = "on"
    /\ alarmTick \/ inbox.hello \/ inbox.clip > 0 \/ inbox.stop \/ installWake
    /\ worker' = [IdleWorker EXCEPT !.up = TRUE, !.reconcilePhase = "get", !.skipAlarmSweep = alarmTick]
    /\ alarmArmed' = IF installWake THEN TRUE ELSE alarmArmed
    /\ installWake' = FALSE
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   driver, popup, inbox, alarmTick, otherPresses, metaVars>>

ReconcileGet ==
    /\ WorkerUp /\ worker.reconcilePhase = "get"
    /\ LET pending == storedRun.active \/ HasAnySweep
       IN /\ worker' = [worker EXCEPT !.reconcilePhase = "arm",
                                      !.skipAlarmSweep = worker.skipAlarmSweep /\ storedRun.active]
          /\ alarmArmed' = pending
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   driver, eventVars, metaVars>>

WriteOffDeadRun(rescued) ==
    LET outcome == DeadOutcome(storedRun) IN
    /\ storedRun' = NoStoredRun
    /\ lastOutcome' = outcome
    /\ retryLocked' = (outcome = "blocked")
    /\ sweepMarks' = sweepMarks \cup {"sweep"}
    /\ tabs' = RemarkTabs(tabs, "current", "sweep")
    /\ audit' = [audit EXCEPT !.hidRefusal = @ \/ HidesRefusal(outcome),
                              !.sawRefusal = FALSE,
                              !.rescuedHealthy = @ \/ rescued]

ReconcileArm ==
    /\ WorkerUp /\ worker.reconcilePhase = "arm"
    /\ IF storedRun.active
       THEN /\ WriteOffDeadRun(FALSE)
            /\ worker' = [worker EXCEPT !.reconcilePhase = "writeOff"]
            /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset,
                           inFlightTab, inFlightSent, clipReplies, resweepMarks, alarmArmed,
                           driver, eventVars, kills, faults>>
       ELSE /\ worker' = [worker EXCEPT !.reconcilePhase = "ready"]
            /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

DeadWriteOff(field) ==
    /\ WorkerUp /\ worker[field] = "writeOff"
    /\ worker' = [worker EXCEPT ![field] = IF field = "reconcilePhase" THEN "query" ELSE "deadQuery"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

DeadQuery(field) ==
    /\ WorkerUp /\ worker[field] = IF field = "reconcilePhase" THEN "query" ELSE "deadQuery"
    /\ worker' = [worker EXCEPT ![field] = IF field = "reconcilePhase" THEN "remove" ELSE "deadRemove",
                                !.sweepSnapshot = {t \in Tabs : SweepableTab(t)}]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, driver, eventVars, metaVars>>

DeadRemove(field) ==
    /\ WorkerUp /\ worker[field] = IF field = "reconcilePhase" THEN "remove" ELSE "deadRemove"
    /\ worker' = [worker EXCEPT ![field] = IF field = "reconcilePhase" THEN "ready" ELSE "none",
                                !.sweepSnapshot = {}]
    /\ \/ /\ tabs' = ShutTabs(tabs, worker.sweepSnapshot)
          /\ ClearInFlightOn(worker.sweepSnapshot)
          /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab(worker.sweepSnapshot)]
          /\ UNCHANGED faults
       \/ /\ SpendFault
          /\ UNCHANGED <<tabVars, audit>>
    /\ UNCHANGED <<worldVars, storageVars, driver, eventVars, kills>>

IdleStop ==
    /\ (WorkerIdle \/ (WorkerReady /\ worker.alarmPhase = "retrySettle" /\ ~DriverLive /\ ~alarmTick))
    /\ ~inbox.hello /\ inbox.clip = 0 /\ ~inbox.stop
    /\ WorkerMemoryLost
    /\ UNCHANGED <<worldVars, tabVars, storageVars, popup, installWake, otherPresses, metaVars>>

-----------------------------------------------------------------------------

OnAlarm ==
    /\ WorkerReady /\ alarmTick /\ worker.alarmPhase \in {"none", "retrySettle"}
    /\ alarmTick' = FALSE
    /\ IF worker.alarmPhase = "retrySettle"
       THEN IF storedRun.active
            THEN /\ WriteOffDeadRun(FALSE)
                 /\ worker' = [worker EXCEPT !.alarmPhase = "writeOff", !.quietTicks = 0]
                 /\ UNCHANGED <<alarmArmed, driver, popup>>
            ELSE /\ worker' = [worker EXCEPT !.alarmPhase = IF HasAnySweep THEN "sweepQuery" ELSE "clear"]
                 /\ alarmArmed' = HasAnySweep
                 /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, driver, popup, audit>>
       ELSE CASE DriverLive /\ driver.phase \in {"crashed", "dead"} /\ worker.quietTicks = 1 ->
              /\ driver' = IdleDriver
              /\ popup' = IF popup = "clip" THEN "open" ELSE popup
              /\ IF storedRun.active
                 THEN /\ WriteOffDeadRun(driver.phase # "crashed")
                      /\ worker' = [worker EXCEPT !.alarmPhase = "writeOff", !.quietTicks = 0]
                      /\ UNCHANGED alarmArmed
                 ELSE /\ worker' = [worker EXCEPT !.alarmPhase = IF HasAnySweep THEN "none" ELSE "clear",
                                                  !.quietTicks = 0]
                      /\ alarmArmed' = HasAnySweep
                      /\ audit' = [audit EXCEPT !.rescuedHealthy = @ \/ driver.phase # "crashed"]
                      /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks>>
         [] DriverLive /\ driver.phase \in {"crashed", "dead"} /\ worker.quietTicks = 0 ->
              /\ worker' = [worker EXCEPT !.quietTicks = 1]
              /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, alarmArmed, driver, popup, audit>>
         [] ~(DriverLive /\ driver.phase \in {"crashed", "dead"}) /\ worker.skipAlarmSweep ->
              /\ worker' = [worker EXCEPT !.skipAlarmSweep = FALSE]
              /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, alarmArmed, driver, popup, audit>>
         [] ~(DriverLive /\ driver.phase \in {"crashed", "dead"}) /\ ~worker.skipAlarmSweep /\ HasAnySweep ->
              /\ worker' = [worker EXCEPT !.alarmPhase = "sweepQuery"]
              /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, alarmArmed, driver, popup, audit>>
         [] DriverLive /\ driver.phase \in DriverPhases /\ ~HasAnySweep ->
              UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, alarmArmed, worker, driver, popup, audit>>
         [] OTHER ->
              /\ ~DriverLive
              /\ worker' = [worker EXCEPT !.alarmPhase = "clear"]
              /\ alarmArmed' = FALSE
              /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, driver, popup, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset,
                   inFlightTab, inFlightSent, clipReplies, resweepMarks,
                   inbox, installWake, otherPresses, kills, faults>>

AlarmSweepQuery ==
    /\ WorkerUp /\ worker.alarmPhase = "sweepQuery"
    /\ ~\E t \in Tabs : tabs[t].mark = "resweep" /\ tabs[t].loc = "connect" /\ ~tabs[t].frozen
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
    /\ UNCHANGED <<worldVars, storedRun, lastOutcome, alarmArmed, driver, eventVars, kills>>

AlarmSweepAdvance ==
    /\ WorkerUp /\ worker.alarmPhase = "advance"
    /\ IF ~DriverLive /\ ~storedRun.active /\ ~HasAnySweep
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
    /\ popup' = IF popup = "hello" THEN "open" ELSE popup
    /\ audit' = [audit EXCEPT !.staleDeadOnOpen = @ \/ (popup = "hello" /\ storedRun.active /\ ~DriverLive /\ worker.alarmPhase # "retrySettle")]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, faults>>

ClaimRun ==
    /\ driver' = [IdleDriver EXCEPT !.phase = "arm"]
    /\ alarmArmed' = TRUE
    /\ tabIdsReset' = FALSE
    /\ inFlightTab' = 0
    /\ inFlightSent' = 0
    /\ clipReplies' = <<>>
    /\ audit' = [audit EXCEPT !.sawRefusal = FALSE,
                              !.startedWhileLocked = @ \/ retryLocked]

HandleClip ==
    /\ WorkerReady /\ inbox.clip > 0
    /\ inbox' = [inbox EXCEPT !.clip = @ - 1]
    /\ IF DriverLive \/ storedRun.active
       THEN /\ storedRun.active
            /\ popup' = IF popup = "clip" THEN "open" ELSE popup
            /\ audit' = [audit EXCEPT !.answeredUnrecorded = @ \/ (popup = "clip" /\ ~storedRun.active)]
            /\ UNCHANGED <<tabIdsReset, inFlightTab, inFlightSent, clipReplies, alarmArmed, driver>>
       ELSE IF retryLocked
       THEN /\ popup' = IF popup = "clip" THEN "open" ELSE popup
            /\ UNCHANGED <<tabIdsReset, inFlightTab, inFlightSent, clipReplies, alarmArmed, driver, audit>>
       ELSE /\ ClaimRun
            /\ UNCHANGED popup
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, retryLocked,
                   tabs, storedRun, lastOutcome, sweepMarks, resweepMarks, worker,
                   alarmTick, installWake, otherPresses, kills, faults>>

HandleStop ==
    /\ WorkerReady /\ inbox.stop
    /\ inbox' = [inbox EXCEPT !.stop = FALSE]
    /\ popup' = IF popup = "stop" THEN "open" ELSE popup
    /\ IF DriverLive
       THEN /\ driver' = [driver EXCEPT !.stop = TRUE]
            /\ storedRun' = IF storedRun.active THEN [storedRun EXCEPT !.stop = TRUE] ELSE storedRun
       ELSE UNCHANGED <<driver, storedRun>>
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks, alarmArmed,
                   worker, alarmTick, installWake, otherPresses, metaVars>>

-----------------------------------------------------------------------------

DecideOutcome(outcome, nextDriver) ==
    /\ driver' = [IdleDriver EXCEPT !.phase = "decide",
                                    !.outcome = outcome,
                                    !.tab = nextDriver.tab,
                                    !.signInCount = nextDriver.signInCount]
    /\ storedRun' = IF storedRun.active THEN [storedRun EXCEPT !.outcome = outcome] ELSE storedRun

GoPhase(phase, nextDriver) ==
    /\ driver' = [nextDriver EXCEPT !.phase = phase]
    /\ UNCHANGED storedRun

UntilStop(phase, nextDriver) ==
    IF nextDriver.stop THEN DecideOutcome("stopped", nextDriver) ELSE GoPhase(phase, nextDriver)

DriverArm ==
    /\ DriverIn("arm")
    /\ worker' = ResetQuiet
    /\ driver' = [driver EXCEPT !.phase = "record"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, eventVars, metaVars>>

DriverRecord ==
    /\ DriverIn("record")
    /\ worker' = ResetQuiet
    /\ \/ /\ storedRun' = NewStoredRun(driver.stop)
          /\ popup' = IF popup = "clip" THEN "open" ELSE popup
          /\ audit' = [audit EXCEPT !.answeredUnrecorded = @ \/ (popup = "clip" /\ ~storedRun'.active)]
          /\ IF driver.stop
             THEN driver' = [driver EXCEPT !.phase = "decide", !.outcome = "stopped"]
             ELSE driver' = [driver EXCEPT !.phase = "open"]
          /\ UNCHANGED <<alarmArmed, faults>>
       \/ /\ "StorageFail" \notin DisabledFaults /\ SpendFault
          /\ storedRun' = NoStoredRun
          /\ popup' = IF popup = "clip" THEN "open" ELSE popup
          /\ driver' = IF HasAnySweep THEN IdleDriver ELSE [IdleDriver EXCEPT !.phase = "clear"]
          /\ UNCHANGED <<alarmArmed, audit>>
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   inbox, alarmTick, installWake, otherPresses, kills>>

DriverOpen ==
    /\ DriverIn("open")
    /\ worker' = ResetQuiet
    /\ \/ /\ FreeTabs # {}
          /\ LET chosen == CHOOSE t \in FreeTabs : \A other \in FreeTabs : t <= other
                 opened == [driver EXCEPT !.tab = chosen, !.signInCount = @ + 1]
             IN /\ tabs' = [tabs EXCEPT ![chosen] = NewRunTab]
                /\ UntilStop("keep", opened)
          /\ UNCHANGED faults
       \/ /\ SpendFault
          /\ DecideOutcome("interrupted", driver)
          /\ UNCHANGED tabs
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, lastOutcome,
                   sweepMarks, resweepMarks, alarmArmed, eventVars, kills, audit>>

DriverKeep ==
    /\ DriverIn("keep")
    /\ worker' = ResetQuiet
    /\ \/ /\ tabs[driver.tab].loc = "none" /\ DecideOutcome("tabClosed", driver) /\ UNCHANGED faults
       \/ /\ tabs[driver.tab].loc # "none" /\ SpendFault /\ DecideOutcome("interrupted", driver)
       \/ /\ tabs[driver.tab].loc # "none" /\ UntilStop("poll", driver) /\ UNCHANGED faults
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, audit>>

DriverPoll ==
    /\ DriverIn("poll")
    /\ LET loc == tabs[driver.tab].loc IN
       /\ loc \notin {"signin", "connect"} \/ driver.stop \/ ~online
       /\ worker' = ResetQuiet
       /\ \/ /\ loc # "none" /\ SpendFault /\ DecideOutcome("interrupted", driver) /\ UNCHANGED audit
          \/ /\ UNCHANGED faults
             /\ IF loc = "none"
                THEN DecideOutcome("tabClosed", driver) /\ UNCHANGED audit
                ELSE IF ~online
                THEN DecideOutcome("interrupted", driver) /\ UNCHANGED audit
                ELSE IF loc = "coupons"
                THEN UntilStop("context", driver) /\ UNCHANGED audit
                ELSE IF loc = "otherKroger"
                THEN /\ audit' = [audit EXCEPT !.sawRefusal = TRUE]
                     /\ DecideOutcome("blocked", driver)
                ELSE IF loc \in {"login", "away"}
                THEN GoPhase("access", driver) /\ UNCHANGED audit
                ELSE IF loc \in {"refused", "errorPage"}
                THEN GoPhase("probe", driver) /\ UNCHANGED audit
                ELSE DecideOutcome("stopped", driver) /\ UNCHANGED audit
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills>>

DriverProbe ==
    /\ DriverIn("probe")
    /\ worker' = ResetQuiet
    /\ LET loc == tabs[driver.tab].loc IN
       \/ /\ loc \notin {"none", "errorPage"} /\ SpendFault
          /\ DecideOutcome("interrupted", driver) /\ UNCHANGED audit
       \/ /\ UNCHANGED faults
          /\ audit' = [audit EXCEPT !.sawRefusal = @ \/ loc = "refused"]
          /\ IF loc = "none" THEN DecideOutcome("tabClosed", driver)
             ELSE IF loc = "errorPage" THEN DecideOutcome("interrupted", driver)
             ELSE IF loc = "refused" THEN DecideOutcome("blocked", driver)
             ELSE UntilStop("poll", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills>>

DriverDeadline ==
    /\ DriverIn("poll") /\ online /\ ~driver.stop
    /\ tabs[driver.tab].loc \in {"signin", "connect", "refused"}
    /\ tabs[driver.tab].frozen
    /\ worker' = ResetQuiet
    /\ DecideOutcome("interrupted", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, metaVars>>

DriverAccess ==
    /\ DriverIn("access")
    /\ worker' = ResetQuiet
    /\ \/ /\ SpendFault /\ DecideOutcome("interrupted", driver)
       \/ /\ DecideOutcome("needsSignIn", driver) /\ UNCHANGED faults
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, audit>>

DriverContext ==
    /\ DriverIn("context")
    /\ worker' = ResetQuiet
    /\ LET err == ReadRequestOutcome(driver.tab) IN
       /\ audit' = [audit EXCEPT !.sawRefusal = @ \/ err = "blocked"]
       /\ IF err # "none"
          THEN DecideOutcome(err, driver)
          ELSE IF kroger = "noStore"
          THEN IF ~driver.contextRetried
               THEN GoPhase("context", [driver EXCEPT !.contextRetried = TRUE])
               ELSE DecideOutcome("noContext", driver)
          ELSE LET pages == IF "MultiPage" \notin DisabledFaults /\ Coupons > 1 THEN 2 ELSE 1
               IN UntilStop("list", [driver EXCEPT !.contextRetried = FALSE, !.pagesLeft = pages])
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, faults>>

DriverList ==
    /\ DriverIn("list")
    /\ worker' = ResetQuiet
    /\ LET err == ReadRequestOutcome(driver.tab) IN
       /\ audit' = [audit EXCEPT !.sawRefusal = @ \/ err = "blocked"]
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
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, faults>>

DriverLaunchClip ==
    /\ DriverIn("clip")
    /\ driver.remaining > 0
    /\ inFlightSent + Len(clipReplies) < MaxInFlight
    /\ ~driver.stop
    /\ driver.pendingHalt = "none"
    /\ worker' = ResetQuiet
    /\ \/ /\ inFlightTab' = driver.tab
          /\ inFlightSent' = inFlightSent + 1
          /\ driver' = [driver EXCEPT !.remaining = @ - 1]
          /\ audit' = [audit EXCEPT !.clipAfterStop = @ \/ driver.stop]
          /\ UNCHANGED faults
       \/ /\ "StorageFail" \notin DisabledFaults /\ SpendFault
          /\ driver' = [driver EXCEPT !.pendingHalt = MergeHalt(@, "interrupted")]
          /\ UNCHANGED <<inFlightTab, inFlightSent, audit>>
    /\ UNCHANGED <<worldVars, tabs, clipReplies, storageVars, eventVars, kills>>

DriverReceiveClip ==
    /\ DriverIn("clip")
    /\ worker' = ResetQuiet
    /\ \/ /\ Len(clipReplies) > 0
          /\ LET reply == Head(clipReplies)
                 rest == Tail(clipReplies)
             IN /\ clipReplies' = rest
                /\ inFlightTab' = IF inFlightSent = 0 /\ Len(rest) = 0 THEN 0 ELSE inFlightTab
                /\ audit' = [audit EXCEPT !.sawRefusal = @ \/ reply = "blocked"]
                /\ storedRun' = IF reply = "blocked" /\ storedRun.active
                                THEN [storedRun EXCEPT !.outcome = "blocked"]
                                ELSE storedRun
                /\ CASE reply \in {"clipped", "alreadyClipped"} ->
                          driver' = [driver EXCEPT !.cardChanged = TRUE, !.refusedStreak = 0]
                     [] reply = "unavailable" ->
                          driver' = [driver EXCEPT !.refusedStreak = 0]
                     [] reply = "refused" ->
                          LET nextStreak == IF driver.refusedStreak < RefuseLimit THEN driver.refusedStreak + 1 ELSE RefuseLimit
                          IN driver' = [driver EXCEPT !.refusedStreak = nextStreak,
                                                      !.pendingHalt = IF nextStreak = RefuseLimit
                                                                      THEN MergeHalt(@, "failing")
                                                                      ELSE @]
                     [] OTHER ->
                          driver' = [driver EXCEPT !.pendingHalt = MergeHalt(@, ReplyToOutcome[reply])]
          /\ UNCHANGED inFlightSent
       \/ /\ Len(clipReplies) = 0 /\ inFlightSent > 0
          /\ ReadTransport(driver.tab) # "none"
          /\ inFlightSent' = inFlightSent - 1
          /\ inFlightTab' = IF inFlightSent - 1 = 0 THEN 0 ELSE inFlightTab
          /\ driver' = [driver EXCEPT !.pendingHalt = MergeHalt(@, ReadTransport(driver.tab))]
          /\ UNCHANGED <<clipReplies, storedRun, audit>>
    /\ UNCHANGED <<worldVars, tabs, lastOutcome, sweepMarks, resweepMarks, alarmArmed, eventVars, kills, faults>>

DriverClipDone ==
    /\ DriverIn("clip")
    /\ inFlightSent = 0 /\ Len(clipReplies) = 0
    /\ driver.pendingHalt # "none" \/ driver.stop \/ driver.remaining = 0
    /\ worker' = ResetQuiet
    /\ IF driver.pendingHalt # "none"
       THEN DecideOutcome(driver.pendingHalt, driver)
       ELSE IF driver.stop
       THEN DecideOutcome("stopped", driver)
       ELSE IF driver.cardChanged
       THEN GoPhase("totals", [IdleDriver EXCEPT !.tab = driver.tab, !.signInCount = driver.signInCount])
       ELSE DecideOutcome("done", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, metaVars>>

DriverTotals ==
    /\ DriverIn("totals")
    /\ worker' = ResetQuiet
    /\ LET err == ReadRequestOutcome(driver.tab) IN
       /\ audit' = [audit EXCEPT !.sawRefusal = @ \/ err = "blocked"]
       /\ DecideOutcome(IF err = "blocked" THEN "blocked" ELSE "done", driver)
    /\ UNCHANGED <<worldVars, tabVars, lastOutcome, sweepMarks, resweepMarks,
                   alarmArmed, eventVars, kills, faults>>

DriverDecide ==
    /\ DriverIn("decide")
    /\ worker' = ResetQuiet
    /\ IF driver.tab # 0 /\ driver.outcome # "tabClosed"
       THEN driver' = [driver EXCEPT !.phase = "close"]
       ELSE driver' = [IdleDriver EXCEPT !.phase = "settle", !.outcome = driver.outcome, !.closeFailed = FALSE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, eventVars, metaVars>>

DriverClose ==
    /\ DriverIn("close")
    /\ worker' = ResetQuiet
    /\ LET t == driver.tab IN
       \/ /\ UNCHANGED faults
          /\ tabs' = ShutTabs(tabs, {t})
          /\ ClearInFlightOn({t})
          /\ audit' = [audit EXCEPT !.closedUserTab = @ \/ HitsUserTab({t})]
          /\ driver' = [IdleDriver EXCEPT !.phase = "settle", !.outcome = driver.outcome, !.closeFailed = FALSE]
       \/ /\ tabs[t].loc # "none" /\ SpendFault
          /\ driver' = [IdleDriver EXCEPT !.phase = "settle", !.outcome = driver.outcome, !.closeFailed = TRUE]
          /\ UNCHANGED <<tabVars, audit>>
    /\ UNCHANGED <<worldVars, storageVars, eventVars, kills>>

DriverSettle ==
    /\ DriverIn("settle")
    /\ \/ /\ UNCHANGED faults
          /\ worker' = ResetQuiet
          /\ storedRun' = NoStoredRun
          /\ lastOutcome' = driver.outcome
          /\ retryLocked' = (driver.outcome = "blocked")
          /\ sweepMarks' = IF driver.closeFailed THEN sweepMarks \cup {"sweep"} ELSE sweepMarks
          /\ tabs' = RemarkTabs(tabs, "current", IF driver.closeFailed THEN "sweep" ELSE "retired")
          /\ audit' = [audit EXCEPT !.hidRefusal = @ \/ HidesRefusal(driver.outcome),
                                    !.sawRefusal = FALSE]
          /\ IF ~driver.closeFailed /\ ~HasAnySweep
             THEN driver' = [IdleDriver EXCEPT !.phase = "clear"]
             ELSE driver' = IdleDriver
       \/ /\ "StorageFail" \notin DisabledFaults /\ SpendFault
          /\ worker' = [ResetQuiet EXCEPT !.alarmPhase = "retrySettle"]
          /\ driver' = IdleDriver
          /\ UNCHANGED <<retryLocked, tabs, storedRun, lastOutcome, sweepMarks, audit>>
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset,
                   inFlightTab, inFlightSent, clipReplies, resweepMarks, alarmArmed, eventVars, kills>>

DriverClear ==
    /\ DriverIn("clear")
    /\ worker' = ResetQuiet
    /\ alarmArmed' = IF HasAnySweep THEN alarmArmed ELSE FALSE
    /\ driver' = IdleDriver
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks,
                   eventVars, metaVars>>

DriverCrash ==
    /\ WorkerUp /\ driver.phase \in DriverPhases /\ SpendFault
    /\ driver' = [driver EXCEPT !.phase = "crashed"]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, eventVars, kills, audit>>

-----------------------------------------------------------------------------

AlarmFire ==
    /\ alarmArmed /\ ~alarmTick /\ browser = "open" /\ extension = "on"
    /\ ~(DriverLive /\ driver.phase \in DriverPhases /\ ~HasAnySweep /\ worker.alarmPhase = "none")
    /\ alarmTick' = TRUE
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, popup, inbox,
                   installWake, otherPresses, metaVars>>

PopupOpen ==
    /\ "Popup" \notin DisabledFaults
    /\ popup = "closed" /\ browser = "open" /\ extension = "on"
    /\ popup' = "hello" /\ inbox' = [inbox EXCEPT !.hello = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, metaVars>>

PopupClose ==
    /\ "Popup" \notin DisabledFaults
    /\ popup \in {"open", "noAnswer"}
    /\ popup' = "closed"
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, inbox, alarmTick, installWake, otherPresses, metaVars>>

PressClip ==
    /\ popup = "open" /\ ~storedRun.active /\ online /\ inbox.clip < 2
    /\ popup' = "clip"
    /\ inbox' = [inbox EXCEPT !.clip = @ + 1]
    /\ audit' = [audit EXCEPT !.clipsPressed = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, faults>>

PressOther ==
    /\ "Popup" \notin DisabledFaults
    /\ otherPresses < MaxPresses - 1 /\ browser = "open" /\ extension = "on" /\ online /\ inbox.clip < 2
    /\ otherPresses' = otherPresses + 1
    /\ inbox' = [inbox EXCEPT !.clip = @ + 1]
    /\ audit' = [audit EXCEPT !.clipsPressed = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, popup, alarmTick, installWake, kills, faults>>

RetryPress ==
    /\ popup \in {"closed", "open", "noAnswer"} /\ browser = "open" /\ extension = "on" /\ online
    /\ ~storedRun.active /\ ~DriverLive /\ ~retryLocked
    /\ lastOutcome \in RetryableOutcomes \cup {"none"} /\ inbox.clip = 0
    /\ popup' = "clip"
    /\ inbox' = [inbox EXCEPT !.clip = 1]
    /\ audit' = [audit EXCEPT !.clipsPressed = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, faults>>

PressStop ==
    /\ popup = "open" /\ storedRun.active /\ ~storedRun.stop /\ ~inbox.stop /\ SpendFault
    /\ popup' = "stop" /\ inbox' = [inbox EXCEPT !.stop = TRUE]
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, alarmTick, installWake, otherPresses, kills, audit>>

PopupTimeout ==
    /\ "PopupTimeout" \notin DisabledFaults
    /\ popup \in PopupWaiting
    /\ (~worker.up \/ (popup = "clip" /\ inbox.clip = 0 /\ ~DriverLive) \/ "Popup" \notin DisabledFaults)
    /\ popup' = "noAnswer"
    /\ UNCHANGED <<worldVars, tabVars, storageVars, worker, driver, inbox, alarmTick, installWake, otherPresses, metaVars>>

-----------------------------------------------------------------------------

FreezeTab(t) ==
    /\ "Freeze" \notin DisabledFaults
    /\ tabs[t].owner = "extension" /\ tabs[t].loc \in {"signin", "coupons"} /\ ~tabs[t].frozen /\ SpendFault
    /\ tabs' = [tabs EXCEPT ![t].frozen = TRUE]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, kills, audit>>

ThawTab(t) ==
    /\ tabs[t].frozen
    /\ tabs' = [tabs EXCEPT ![t].frozen = FALSE]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

UserClosesTab(t) ==
    /\ tabs[t].loc # "none" /\ browser = "open"
    /\ IF tabs[t].owner = "user" THEN UNCHANGED faults ELSE SpendFault
    /\ tabs' = [tabs EXCEPT ![t] = EmptyTab]
    /\ ClearInFlightOn({t})
    /\ UNCHANGED <<worldVars, storageVars, worker, driver, eventVars, kills, audit>>

TabNavigatesAway(t) ==
    /\ "TabAway" \notin DisabledFaults
    /\ tabs[t].owner = "extension" /\ tabs[t].loc = "coupons" /\ SpendFault
    /\ tabs' = [tabs EXCEPT ![t].loc = "away"]
    /\ ClearInFlightOn({t})
    /\ UNCHANGED <<worldVars, storageVars, worker, driver, eventVars, kills, audit>>

GoOffline ==
    /\ online /\ SpendFault /\ online' = FALSE
    /\ UNCHANGED <<browser, extension, kroger, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, kills, audit>>

GoOnline ==
    /\ ~online /\ online' = TRUE
    /\ UNCHANGED <<browser, extension, kroger, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, metaVars>>

KrogerChanges(nextState) ==
    /\ "Kroger" \notin DisabledFaults
    /\ DriverLive \/ inbox.clip > 0
    /\ kroger = "ok" /\ SpendFault /\ kroger' = nextState
    /\ UNCHANGED <<browser, extension, online, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, kills, audit>>

KrogerRecovers ==
    /\ kroger # "ok" /\ kroger' = "ok"
    /\ UNCHANGED <<browser, extension, online, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, metaVars>>

SessionLapses(nextSession) ==
    /\ "Session" \notin DisabledFaults
    /\ session = "in" /\ SpendFault /\ session' = nextSession
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, kills, audit>>

UserSignsIn ==
    /\ session = "out" /\ browser = "open" /\ session' = "in"
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, metaVars>>

RetryLockExpires ==
    /\ retryLocked /\ retryLocked' = FALSE
    /\ UNCHANGED <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset,
                   tabVars, storageVars, worker, driver, eventVars, metaVars>>

SignInLands(t) ==
    /\ tabs[t].loc = "signin" /\ ~tabs[t].frozen /\ online /\ browser = "open"
    /\ IF kroger = "refusing"
       THEN \E dest \in {"refused", "otherKroger"} :
              /\ tabs' = [tabs EXCEPT ![t].loc = dest]
              /\ UNCHANGED session
       ELSE IF session = "out"
       THEN /\ tabs' = [tabs EXCEPT ![t].loc = "login"]
            /\ UNCHANGED session
       ELSE /\ tabs' = [tabs EXCEPT ![t].loc = "connect"]
            /\ session' = IF session = "lapsed" THEN "in" ELSE session
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, tabIdsReset, retryLocked,
                   inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

SignInLoadFails(t) ==
    /\ "LoadFail" \notin DisabledFaults
    /\ tabs[t].owner = "extension" /\ tabs[t].loc = "signin" /\ ~tabs[t].frozen /\ online /\ SpendFault
    /\ tabs' = [tabs EXCEPT ![t].loc = "errorPage"]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, kills, audit>>

ErrorPageReloads(t) ==
    /\ tabs[t].loc = "errorPage" /\ online /\ browser = "open"
    /\ tabs' = [tabs EXCEPT ![t].loc = "signin"]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

ConnectAuthLands(t) ==
    /\ tabs[t].loc = "connect" /\ ~tabs[t].frozen /\ online /\ browser = "open"
    /\ tabs' = [tabs EXCEPT ![t].loc = "coupons"]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

ClipLands ==
    /\ inFlightSent > 0 /\ inFlightTab # 0 /\ browser = "open" /\ online
    /\ tabs[inFlightTab].loc = "coupons" /\ ~tabs[inFlightTab].frozen
    /\ inFlightSent' = inFlightSent - 1
    /\ IF kroger = "refusing"
       THEN clipReplies' = Append(clipReplies, "blocked") /\ UNCHANGED <<unclippedLeft, faults>>
       ELSE IF session # "in"
       THEN clipReplies' = Append(clipReplies, "signedOut") /\ UNCHANGED <<unclippedLeft, faults>>
       ELSE IF kroger = "failing"
       THEN clipReplies' = Append(clipReplies, "failing") /\ UNCHANGED <<unclippedLeft, faults>>
       ELSE IF kroger = "changed"
       THEN clipReplies' = Append(clipReplies, "outdated") /\ UNCHANGED <<unclippedLeft, faults>>
       ELSE IF kroger = "full"
       THEN clipReplies' = Append(clipReplies, "cardFull") /\ UNCHANGED <<unclippedLeft, faults>>
       ELSE \/ /\ clipReplies' = Append(clipReplies, "clipped")
               /\ unclippedLeft' = IF unclippedLeft > 0 THEN unclippedLeft - 1 ELSE 0
               /\ UNCHANGED faults
            \/ /\ "Kroger" \notin DisabledFaults /\ SpendFault
               /\ \E reply \in {"alreadyClipped", "unavailable", "refused"} :
                    /\ clipReplies' = Append(clipReplies, reply)
                    /\ unclippedLeft' = IF unclippedLeft > 0 THEN unclippedLeft - 1 ELSE 0
    /\ UNCHANGED <<browser, extension, online, kroger, session, tabIdsReset, retryLocked,
                   tabs, inFlightTab, storageVars, worker, driver, eventVars, kills, audit>>

ResidualUserSignIn(t) ==
    /\ "UserTabs" \notin DisabledFaults
    /\ tabs[t].owner = "extension" /\ tabs[t].loc = "login" /\ browser = "open"
    /\ ~(DriverLive /\ driver.tab = t) /\ t \notin worker.sweepSnapshot
    /\ tabs' = [tabs EXCEPT ![t] = [@ EXCEPT !.loc = "coupons", !.owner = "user", !.active = TRUE]]
    /\ session' = "in"
    /\ UNCHANGED <<browser, extension, online, kroger, unclippedLeft, tabIdsReset, retryLocked,
                   inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

UserOpensTab(t) ==
    /\ "UserTabs" \notin DisabledFaults
    /\ browser = "open" /\ t \in FreeTabs /\ Cardinality(FreeTabs) >= 2
    /\ t = CHOOSE x \in FreeTabs : \A y \in FreeTabs : x <= y
    /\ ~\E other \in Tabs : tabs[other].owner = "user"
    /\ tabs' = [tabs EXCEPT ![t] = [loc |-> "coupons", mark |-> "retired", owner |-> "user",
                                    active |-> TRUE, frozen |-> FALSE]]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

UserLeavesTab(t) ==
    /\ tabs[t].owner = "user" /\ tabs[t].active /\ tabs[t].mark \in {"none", "retired"}
    /\ tabs' = [tabs EXCEPT ![t].active = FALSE]
    /\ UNCHANGED <<worldVars, inFlightTab, inFlightSent, clipReplies, storageVars, worker, driver, eventVars, metaVars>>

KillWorker ==
    /\ worker.up /\ kills < MaxKills
    /\ kills' = kills + 1
    /\ WorkerMemoryLost
    /\ UNCHANGED <<worldVars, tabVars, storageVars, popup, installWake, otherPresses, faults, audit>>

ReloadExtension ==
    /\ "Lifecycle" \notin DisabledFaults
    /\ extension = "on" /\ SpendFault
    /\ WorkerMemoryLost /\ alarmArmed' = FALSE /\ installWake' = TRUE /\ popup' = "closed"
    /\ UNCHANGED <<worldVars, tabVars, storedRun, lastOutcome, sweepMarks, resweepMarks, otherPresses, kills, audit>>

DisableExtension ==
    /\ "Lifecycle" \notin DisabledFaults
    /\ extension = "on" /\ SpendFault
    /\ extension' = "off" /\ WorkerMemoryLost /\ popup' = "closed"
    /\ UNCHANGED <<browser, online, kroger, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, installWake, otherPresses, kills, audit>>

EnableExtension ==
    /\ extension = "off" /\ extension' = "on"
    /\ UNCHANGED <<browser, online, kroger, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, metaVars>>

BrowserClose ==
    /\ "Lifecycle" \notin DisabledFaults
    /\ browser = "open" /\ SpendFault
    /\ browser' = "closed" /\ WorkerMemoryLost /\ popup' = "closed" /\ tabIdsReset' = TRUE
    /\ \E keep \in SUBSET {t \in Tabs : tabs[t].loc \notin {"none", "connect"}} :
         tabs' = [t \in Tabs |-> IF t \in keep THEN [tabs[t] EXCEPT !.frozen = FALSE] ELSE EmptyTab]
    /\ inFlightTab' = 0 /\ inFlightSent' = 0 /\ clipReplies' = <<>>
    /\ UNCHANGED <<extension, online, kroger, session, unclippedLeft, retryLocked,
                   storageVars, installWake, otherPresses, kills, audit>>

BrowserOpen ==
    /\ browser = "closed" /\ browser' = "open"
    /\ UNCHANGED <<extension, online, kroger, session, unclippedLeft, tabIdsReset, retryLocked,
                   tabVars, storageVars, worker, driver, eventVars, metaVars>>

-----------------------------------------------------------------------------

ReconcileActions ==
    \/ ReconcileGet
    \/ ReconcileArm
    \/ \E field \in {"reconcilePhase", "alarmPhase"} :
         DeadWriteOff(field) \/ DeadQuery(field) \/ DeadRemove(field)

AlarmActions ==
    \/ OnAlarm \/ AlarmSweepQuery \/ AlarmSweepRemove \/ AlarmSweepAdvance \/ AlarmClear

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

OneRunTab == Cardinality({t \in Tabs : tabs[t].owner = "extension" /\ tabs[t].mark = "current"}) <= 1

NoTabOutlivesRun == (WorkerIdle /\ ~storedRun.active /\ ~HasAnySweep) => \A t \in Tabs : ~LeftoverTab(t)

NeverClosesUsersTab == ~audit.closedUserTab

OneSignInPerRun == driver.signInCount <= 1

NoClipLaunchedAfterStop == ~audit.clipAfterStop

RefusalIsShown == ~audit.hidRefusal

BlockedMeansRefused == (storedRun.outcome = "blocked" \/ driver.outcome = "blocked") => audit.sawRefusal

RetryLockRespected == ~audit.startedWhileLocked

RunNeedsClipTrigger == (storedRun.active \/ DriverLive) => audit.clipsPressed

ClaimLeavesTrace == ~audit.answeredUnrecorded

NoDeadRunOnOpen == ~audit.staleDeadOnOpen

RecordMeansRun == WorkerIdle => ~storedRun.active

QuietWhenIdle == (WorkerIdle /\ ~storedRun.active /\ ~HasAnySweep) => ~alarmArmed

WatchdogOnlyForCrashes == ~audit.rescuedHealthy

BoundedInFlight == inFlightSent + Len(clipReplies) <= MaxInFlight

EveryRunEnds ==
    /\ storedRun.active ~> ((~storedRun.active /\ ~DriverLive /\ lastOutcome # "none") \/ extension = "off")
    /\ DriverLive ~> (~DriverLive \/ extension = "off")

TabsGetClosed == \A t \in Tabs : LeftoverTab(t) ~> (~LeftoverTab(t) \/ extension = "off")

EventuallyClipped ==
    <>[](\/ unclippedLeft = 0
         \/ lastOutcome \in {"stopped", "outdated"}
         \/ (lastOutcome = "needsSignIn" /\ session = "out")
         \/ extension = "off")

PopupAlwaysSettles == (popup \in PopupWaiting) ~> (popup \notin PopupWaiting)

HealthyWorkerAnswers ==
    (popup \in PopupWaiting /\ browser = "open" /\ extension = "on")
    ~> (popup \in {"open", "closed"} \/ browser = "closed" \/ extension = "off")

GoesQuiet == (~storedRun.active /\ ~DriverLive) ~> (~alarmArmed \/ storedRun.active \/ DriverLive \/ extension = "off")

=============================================================================
