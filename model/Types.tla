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
    DisabledScenarios

ASSUME
    /\ Coupons \in 1..4
    /\ MaxInFlight \in 1..2
    /\ RefuseLimit \in 1..3
    /\ MaxKills \in Nat
    /\ MaxFaults \in Nat
    /\ MaxPresses \in 1..2
    /\ TabSlots \in 3..5
    /\ DisabledScenarios \subseteq {
         "UserTabs", "Popup", "Stop", "Freeze", "TabAway",
         "Kroger", "Session", "Lifecycle", "LoadFail",
         "StorageFail", "PopupTimeout", "SpuriousTimeout", "MultiPage"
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

ReconcilePhases == {"none", "get", "arm", "query", "remove", "ready"}

AlarmPhases == {
    "none", "rescueQuery", "rescueRemove",
    "sweepQuery", "sweepRemove", "advance", "clear"
}

EmptyTab == [
    loc |-> "none",
    mark |-> "none",
    owner |-> "none",
    active |-> FALSE,
    frozen |-> FALSE,
    connectTicks |-> 0
]

NewRunTab == [
    loc |-> "signin",
    mark |-> "current",
    owner |-> "extension",
    active |-> FALSE,
    frozen |-> FALSE,
    connectTicks |-> 0
]

NoStoredRun == [active |-> FALSE, stop |-> FALSE, outcome |-> "none"]

NewStoredRun(stopFlag) == [active |-> TRUE, stop |-> stopFlag, outcome |-> "none"]

IdleWorker == [
    up |-> FALSE,
    reconcilePhase |-> "none",
    alarmPhase |-> "none",
    pendingSettle |-> FALSE,
    pendingOutcome |-> "none",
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
    sawRefusal |-> FALSE,
    refusalWriteFailed |-> FALSE,
    hidRefusal |-> FALSE,
    closedUserTab |-> FALSE,
    rescuedHealthy |-> FALSE,
    stopDelivered |-> FALSE,
    stopPersisted |-> FALSE,
    haltSeen |-> FALSE,
    refusedSeq |-> 0,
    blockedCooldown |-> FALSE
]

VARIABLES
    browser, extension, online, kroger, session, unclippedLeft, refusedCount,
    tabIdsReset, retryLocked, stepAlarms,
    tabs, inFlightTab, inFlightSent, clipReplies,
    storedRun, lastOutcome, sweepMarks, resweepMarks, alarmArmed,
    worker, driver,
    popup, inbox, alarmTick, installWake, otherPresses,
    kills, faults, stopPressed, audit

worldVars == <<browser, extension, online, kroger, session, unclippedLeft, refusedCount, tabIdsReset, retryLocked, stepAlarms>>
tabVars == <<tabs, inFlightTab, inFlightSent, clipReplies>>
storageVars == <<storedRun, lastOutcome, sweepMarks, resweepMarks, alarmArmed>>
eventVars == <<popup, inbox, alarmTick, installWake, otherPresses>>
metaVars == <<kills, faults, stopPressed, audit>>
vars == <<worldVars, tabVars, storageVars, worker, driver, eventVars, metaVars>>

TypeOK ==
    /\ browser \in {"open", "closed"}
    /\ extension \in {"on", "off"}
    /\ online \in BOOLEAN
    /\ kroger \in KrogerStates
    /\ session \in {"in", "lapsed", "out"}
    /\ unclippedLeft \in 0..Coupons
    /\ refusedCount \in 0..Coupons
    /\ tabIdsReset \in BOOLEAN
    /\ retryLocked \in BOOLEAN
    /\ stepAlarms \in 0..2
    /\ DOMAIN tabs = Tabs
    /\ \A t \in Tabs :
         /\ DOMAIN tabs[t] = {"loc", "mark", "owner", "active", "frozen", "connectTicks"}
         /\ tabs[t].loc \in TabLocations
         /\ tabs[t].mark \in MarkBuckets
         /\ tabs[t].owner \in {"none", "extension", "user"}
         /\ tabs[t].active \in BOOLEAN
         /\ tabs[t].frozen \in BOOLEAN
         /\ tabs[t].connectTicks \in 0..1
    /\ inFlightTab \in Tabs \cup {0}
    /\ inFlightSent \in 0..Coupons
    /\ clipReplies \in Seq(ClipReplies)
    /\ Len(clipReplies) <= Coupons
    /\ DOMAIN storedRun = {"active", "stop", "outcome"}
    /\ storedRun.active \in BOOLEAN
    /\ storedRun.stop \in BOOLEAN
    /\ storedRun.outcome \in Outcomes \cup {"none"}
    /\ lastOutcome \in Outcomes \cup {"none"}
    /\ sweepMarks \subseteq {"sweep", "sweeping"}
    /\ resweepMarks \subseteq {"resweep", "resweeping"}
    /\ alarmArmed \in BOOLEAN
    /\ DOMAIN worker = {"up", "reconcilePhase", "alarmPhase", "pendingSettle", "pendingOutcome", "sweepSnapshot", "quietTicks"}
    /\ worker.up \in BOOLEAN
    /\ worker.reconcilePhase \in ReconcilePhases
    /\ worker.alarmPhase \in AlarmPhases
    /\ worker.pendingSettle \in BOOLEAN
    /\ worker.pendingOutcome \in Outcomes \cup {"none"}
    /\ ~worker.pendingSettle => worker.pendingOutcome = "none"
    /\ worker.sweepSnapshot \subseteq Tabs
    /\ (worker.reconcilePhase # "remove" /\ worker.alarmPhase \notin {"rescueRemove", "sweepRemove"}) => worker.sweepSnapshot = {}
    /\ worker.quietTicks \in 0..2
    /\ DOMAIN driver = {
         "phase", "stop", "outcome", "tab", "remaining", "pagesLeft",
         "contextRetried", "cardChanged", "refusedStreak", "pendingHalt",
         "signInCount", "closeFailed"
       }
    /\ driver.phase \in DriverPhases \cup {"none", "crashed"}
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
    /\ popup \in {"closed", "hello", "open", "clip", "running", "stop", "noAnswer"}
    /\ DOMAIN inbox = {"hello", "clip", "stop"}
    /\ inbox.hello \in BOOLEAN
    /\ inbox.clip \in 0..2
    /\ inbox.stop \in BOOLEAN
    /\ alarmTick \in BOOLEAN
    /\ installWake \in BOOLEAN
    /\ otherPresses \in 0..MaxPresses
    /\ kills \in 0..MaxKills
    /\ faults \in 0..MaxFaults
    /\ stopPressed \in BOOLEAN
    /\ DOMAIN audit = {
         "sawRefusal", "refusalWriteFailed", "hidRefusal", "closedUserTab", "rescuedHealthy",
         "stopDelivered", "stopPersisted", "haltSeen", "refusedSeq", "blockedCooldown"
       }
    /\ audit.sawRefusal \in BOOLEAN
    /\ audit.refusalWriteFailed \in BOOLEAN
    /\ audit.hidRefusal \in BOOLEAN
    /\ audit.closedUserTab \in BOOLEAN
    /\ audit.rescuedHealthy \in BOOLEAN
    /\ audit.stopDelivered \in BOOLEAN
    /\ audit.stopPersisted \in BOOLEAN
    /\ audit.haltSeen \in BOOLEAN
    /\ audit.refusedSeq \in 0..RefuseLimit
    /\ audit.blockedCooldown \in BOOLEAN

=============================================================================
