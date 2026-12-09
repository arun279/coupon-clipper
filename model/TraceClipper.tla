---------------------------- MODULE TraceClipper ----------------------------
EXTENDS Clipper, TraceData

CONSTANT TraceId

VARIABLE traceIdx

traceVars == <<vars, traceIdx>>

CurrentRunTabs(tabMap) ==
    {t \in Tabs : tabMap[t].owner = "extension" /\ tabMap[t].mark = "current" /\ tabMap[t].loc # "none"}

AnyExtTabs(tabMap) ==
    {t \in Tabs : tabMap[t].owner = "extension" /\ tabMap[t].loc # "none"}

ExtTabLoc(tabMap) ==
    IF CurrentRunTabs(tabMap) # {}
    THEN tabMap[CHOOSE t \in CurrentRunTabs(tabMap) : TRUE].loc
    ELSE IF AnyExtTabs(tabMap) # {}
    THEN tabMap[CHOOSE t \in AnyExtTabs(tabMap) : TRUE].loc
    ELSE "none"

ExtTabCount(tabMap) == Cardinality(AnyExtTabs(tabMap))

ActionNamed(name) ==
    \/ (name = "WakeWorker" /\ WakeWorker)
    \/ (name = "ReconcileGet" /\ ReconcileGet)
    \/ (name = "ReconcileArm" /\ ReconcileArm)
    \/ (name = "ReconcileQuery" /\ ReconcileQuery)
    \/ (name = "ReconcileRemove" /\ ReconcileRemove)
    \/ (name = "PopupOpen" /\ PopupOpen)
    \/ (name = "PopupClose" /\ PopupClose)
    \/ (name = "PressClip" /\ PressClip)
    \/ (name = "PressOther" /\ PressOther)
    \/ (name = "RetryPress" /\ RetryPress)
    \/ (name = "PressStop" /\ PressStop)
    \/ (name = "HandleHello" /\ HandleHello)
    \/ (name = "HandleClip" /\ HandleClip)
    \/ (name = "HandleStop" /\ HandleStop)
    \/ (name = "DriverArm" /\ DriverArm)
    \/ (name = "DriverRecord" /\ DriverRecord)
    \/ (name = "DriverOpen" /\ DriverOpen)
    \/ (name = "DriverKeep" /\ DriverKeep)
    \/ (name = "DriverPoll" /\ DriverPoll)
    \/ (name = "DriverProbe" /\ DriverProbe)
    \/ (name = "DriverDeadline" /\ DriverDeadline)
    \/ (name = "DriverAccess" /\ DriverAccess)
    \/ (name = "DriverContext" /\ DriverContext)
    \/ (name = "DriverList" /\ DriverList)
    \/ (name = "DriverLaunchClip" /\ DriverLaunchClip)
    \/ (name = "ClipLands" /\ ClipLands)
    \/ (name = "DriverReceiveClip" /\ DriverReceiveClip)
    \/ (name = "DriverClipDone" /\ DriverClipDone)
    \/ (name = "DriverTotals" /\ DriverTotals)
    \/ (name = "DriverDecide" /\ DriverDecide)
    \/ (name = "DriverClose" /\ DriverClose)
    \/ (name = "DriverSettle" /\ DriverSettle)
    \/ (name = "DriverClear" /\ DriverClear)
    \/ (name = "DriverCrash" /\ DriverCrash)
    \/ (name = "AlarmFire" /\ AlarmFire)
    \/ (name = "OnAlarm" /\ OnAlarm)
    \/ (name = "RescueQuery" /\ RescueQuery)
    \/ (name = "RescueRemove" /\ RescueRemove)
    \/ (name = "AlarmSweepQuery" /\ AlarmSweepQuery)
    \/ (name = "AlarmSweepRemove" /\ AlarmSweepRemove)
    \/ (name = "AlarmSweepAdvance" /\ AlarmSweepAdvance)
    \/ (name = "AlarmClear" /\ AlarmClear)
    \/ (name = "KillWorker" /\ KillWorker)
    \/ (name = "RetryLockExpires" /\ RetryLockExpires)
    \/ (name = "SignInLands" /\ \E t \in Tabs : SignInLands(t))
    \/ (name = "SignInLoadFails" /\ \E t \in Tabs : SignInLoadFails(t))
    \/ (name = "ErrorPageReloads" /\ \E t \in Tabs : ErrorPageReloads(t))
    \/ (name = "ConnectAuthLands" /\ \E t \in Tabs : ConnectAuthLands(t))
    \/ (name = "FreezeTab" /\ \E t \in Tabs : FreezeTab(t))
    \/ (name = "ThawTab" /\ \E t \in Tabs : ThawTab(t))
    \/ (name = "TabNavigatesAway" /\ \E t \in Tabs : TabNavigatesAway(t))
    \/ (name = "ResidualUserSignIn" /\ \E t \in Tabs : ResidualUserSignIn(t))
    \/ (name = "UserClosesTab" /\ \E t \in Tabs : UserClosesTab(t))
    \/ (name = "UserOpensTab" /\ \E t \in Tabs : UserOpensTab(t))
    \/ (name = "UserLeavesTab" /\ \E t \in Tabs : UserLeavesTab(t))
    \/ (name = "KrogerChanges" /\ \E s \in KrogerStates \ {"ok"} : KrogerChanges(s))
    \/ (name = "KrogerRecovers" /\ KrogerRecovers)
    \/ (name = "SessionLapses" /\ \E s \in {"lapsed", "out"} : SessionLapses(s))
    \/ (name = "UserSignsIn" /\ UserSignsIn)
    \/ (name = "GoOffline" /\ GoOffline)
    \/ (name = "GoOnline" /\ GoOnline)
    \/ (name = "IdleStop" /\ IdleStop)

MatchesObs(obs) ==
    /\ storedRun'.active = obs.storedActive
    /\ storedRun'.stop = obs.storedStop
    /\ storedRun'.outcome = obs.storedOutcome
    /\ lastOutcome' = obs.lastOutcome
    /\ (sweepMarks' # {}) = obs.sweepNonEmpty
    /\ (resweepMarks' # {}) = obs.resweepNonEmpty
    /\ alarmArmed' = obs.alarmArmed
    /\ retryLocked' = obs.retryLocked
    /\ faults' = obs.faults
    /\ ExtTabLoc(tabs') = obs.extTabLoc
    /\ ExtTabCount(tabs') = obs.extTabCount
    /\ worker'.quietTicks = obs.quietTicks
    /\ worker'.pendingSettle = obs.pendingSettle
    /\ IF obs.action = "ClipLands"
       THEN Len(clipReplies') > 0 /\ clipReplies'[Len(clipReplies')] = obs.clipReply
       ELSE obs.clipReply = "none"

TraceInit ==
    /\ Init
    /\ traceIdx = 0

TraceNext ==
    /\ traceIdx < Len(Traces[TraceId])
    /\ LET step == Traces[TraceId][traceIdx + 1] IN
       /\ ActionNamed(step.action)
       /\ MatchesObs(step)
       /\ traceIdx' = traceIdx + 1

TraceSpec == TraceInit /\ [][TraceNext]_traceVars

TraceNotAccepted == traceIdx < Len(Traces[TraceId])

=============================================================================
