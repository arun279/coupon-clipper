------------------------------- MODULE Types -------------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Coupons,
    MaxInFlight,
    RefuseLimit,
    MaxKills,
    MaxFaults,
    MaxPresses,
    TabSlots,
    DisabledFaults

ASSUME
    /\ Coupons \in 1..3
    /\ MaxInFlight \in 1..2
    /\ RefuseLimit \in 2..3
    /\ MaxKills \in Nat
    /\ MaxFaults \in Nat
    /\ MaxPresses \in 1..2
    /\ TabSlots \in 3..5
    /\ DisabledFaults \subseteq {
         "UserTabs", "Popup", "Freeze", "TabAway",
         "Kroger", "Session", "Lifecycle", "LoadFail",
         "StorageFail", "PopupTimeout", "MultiPage"
       }

Tabs == 1..TabSlots

TabLocations == {
    "none", "signin", "connect", "coupons",
    "otherKroger", "login", "refused", "errorPage", "away"
}

MarkBuckets == {"none", "current", "sweep", "sweeping", "resweep", "resweeping", "retired"}

Outcomes == {
    "done", "nothingToClip", "cardFull", "stopped",
    "needsSignIn", "blocked", "failing", "outdated",
    "noContext", "tabClosed", "interrupted"
}

RetryableOutcomes == Outcomes \ {"done", "nothingToClip", "stopped", "outdated"}

KrogerStates == {"ok", "refusing", "failing", "full", "changed", "noStore"}

ClipReplies == {
    "clipped", "alreadyClipped", "unavailable", "refused",
    "signedOut", "blocked", "failing", "cardFull", "outdated"
}

PopupWaiting == {"hello", "clip", "stop"}

DriverPhases == {
    "arm", "record", "open", "keep", "poll", "probe", "access",
    "context", "list", "clip", "totals", "decide", "close", "settle", "clear"
}

ReconcilePhases == {"none", "get", "arm", "writeOff", "query", "remove", "ready"}

AlarmPhases == {
    "none", "retrySettle", "writeOff", "deadQuery", "deadRemove",
    "sweepQuery", "sweepRemove", "advance", "clear"
}

EmptyTab == [loc |-> "none", mark |-> "none", owner |-> "none", active |-> FALSE, frozen |-> FALSE]

NewRunTab == [loc |-> "signin", mark |-> "current", owner |-> "extension", active |-> FALSE, frozen |-> FALSE]

NoStoredRun == [active |-> FALSE, stop |-> FALSE, outcome |-> "none"]

NewStoredRun(stopFlag) == [active |-> TRUE, stop |-> stopFlag, outcome |-> "none"]

IdleWorker == [
    up |-> FALSE,
    reconcilePhase |-> "none",
    alarmPhase |-> "none",
    skipAlarmSweep |-> FALSE,
    sweepSnapshot |-> {},
    quietTicks |-> 0
]

IdleDriver == [
    phase |-> "none",
    stop |-> FALSE,
    outcome |-> "none",
    tab |-> 0,
    remaining |-> 0,
    pagesLeft |-> 0,
    contextRetried |-> FALSE,
    cardChanged |-> FALSE,
    refusedStreak |-> 0,
    pendingHalt |-> "none",
    signInCount |-> 0,
    closeFailed |-> FALSE
]

EmptyInbox == [hello |-> FALSE, clip |-> 0, stop |-> FALSE]

CleanAudit == [
    clipsPressed |-> FALSE,
    sawRefusal |-> FALSE,
    hidRefusal |-> FALSE,
    closedUserTab |-> FALSE,
    clipAfterStop |-> FALSE,
    startedWhileLocked |-> FALSE,
    staleDeadOnOpen |-> FALSE,
    answeredUnrecorded |-> FALSE,
    rescuedHealthy |-> FALSE
]

VARIABLES
    browser, extension, online, kroger, session, unclippedLeft, tabIdsReset, retryLocked,
    tabs, inFlightTab, inFlightSent, clipReplies,
    storedRun, lastOutcome, sweepMarks, resweepMarks, alarmArmed,
    worker, driver,
    popup, inbox, alarmTick, installWake, otherPresses,
    kills, faults, audit

worldVars == <<browser, extension, online, kroger, session, unclippedLeft, tabIdsReset, retryLocked>>
tabVars == <<tabs, inFlightTab, inFlightSent, clipReplies>>
storageVars == <<storedRun, lastOutcome, sweepMarks, resweepMarks, alarmArmed>>
eventVars == <<popup, inbox, alarmTick, installWake, otherPresses>>
metaVars == <<kills, faults, audit>>
vars == <<worldVars, tabVars, storageVars, worker, driver, eventVars, metaVars>>

TypeOK ==
    /\ browser \in {"open", "closed"}
    /\ extension \in {"on", "off"}
    /\ online \in BOOLEAN
    /\ kroger \in KrogerStates
    /\ session \in {"in", "lapsed", "out"}
    /\ unclippedLeft \in 0..Coupons
    /\ tabIdsReset \in BOOLEAN
    /\ retryLocked \in BOOLEAN
    /\ \A t \in Tabs :
         /\ tabs[t].loc \in TabLocations
         /\ tabs[t].mark \in MarkBuckets
         /\ tabs[t].owner \in {"none", "extension", "user"}
         /\ tabs[t].active \in BOOLEAN
         /\ tabs[t].frozen \in BOOLEAN
    /\ inFlightTab \in Tabs \cup {0}
    /\ inFlightSent \in 0..(MaxInFlight + 1)
    /\ clipReplies \in Seq(ClipReplies)
    /\ Len(clipReplies) <= MaxInFlight
    /\ storedRun.active \in BOOLEAN
    /\ storedRun.stop \in BOOLEAN
    /\ storedRun.outcome \in Outcomes \cup {"none"}
    /\ lastOutcome \in Outcomes \cup {"none"}
    /\ sweepMarks \subseteq {"sweep", "sweeping"}
    /\ resweepMarks \subseteq {"resweep", "resweeping"}
    /\ alarmArmed \in BOOLEAN
    /\ worker.up \in BOOLEAN
    /\ worker.reconcilePhase \in ReconcilePhases
    /\ worker.alarmPhase \in AlarmPhases
    /\ worker.skipAlarmSweep \in BOOLEAN
    /\ worker.sweepSnapshot \subseteq Tabs
    /\ worker.quietTicks \in 0..1
    /\ driver.phase \in DriverPhases \cup {"none", "crashed", "dead"}
    /\ driver.stop \in BOOLEAN
    /\ driver.outcome \in Outcomes \cup {"none"}
    /\ driver.tab \in Tabs \cup {0}
    /\ driver.remaining \in 0..Coupons
    /\ driver.pagesLeft \in 0..2
    /\ driver.contextRetried \in BOOLEAN
    /\ driver.cardChanged \in BOOLEAN
    /\ driver.refusedStreak \in 0..RefuseLimit
    /\ driver.pendingHalt \in Outcomes \cup {"none"}
    /\ driver.signInCount \in 0..2
    /\ driver.closeFailed \in BOOLEAN
    /\ popup \in {"closed", "hello", "open", "clip", "stop", "noAnswer"}
    /\ inbox.hello \in BOOLEAN
    /\ inbox.clip \in 0..2
    /\ inbox.stop \in BOOLEAN
    /\ alarmTick \in BOOLEAN
    /\ installWake \in BOOLEAN
    /\ otherPresses \in 0..MaxPresses
    /\ kills \in 0..MaxKills
    /\ faults \in 0..MaxFaults
    /\ audit.clipsPressed \in BOOLEAN
    /\ audit.sawRefusal \in BOOLEAN
    /\ audit.hidRefusal \in BOOLEAN
    /\ audit.closedUserTab \in BOOLEAN
    /\ audit.clipAfterStop \in BOOLEAN
    /\ audit.startedWhileLocked \in BOOLEAN
    /\ audit.staleDeadOnOpen \in BOOLEAN
    /\ audit.answeredUnrecorded \in BOOLEAN
    /\ audit.rescuedHealthy \in BOOLEAN

=============================================================================
