---------------------------- MODULE TraceClipper ----------------------------
EXTENDS Clipper, TraceData

CONSTANT TraceId

VARIABLE traceIdx

traceVars == <<vars, traceIdx>>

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
    \/ (name = "ConnectAuthLands" /\ \E t \in Tabs : ConnectAuthLands(t))
    \/ (name = "UserClosesTab" /\ \E t \in Tabs : UserClosesTab(t))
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
    /\ (obs.checkStoredOutcome => storedRun'.outcome = obs.storedOutcome)
    /\ lastOutcome' = obs.lastOutcome
    /\ (sweepMarks' # {}) = obs.sweepNonEmpty
    /\ (resweepMarks' # {}) = obs.resweepNonEmpty
    /\ ((obs.action = "WakeWorker" /\ installWake) \/ alarmArmed' = obs.alarmArmed)
    /\ retryLocked' = obs.retryLocked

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
