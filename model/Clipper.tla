------------------------------- MODULE Clipper -------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Coupons, MaxKills, MaxFaults, MaxPresses, NTabs, Bug, Target, Off

Bugs == {"none", "NonAtomicClaim", "RecordBeforeAlarm", "NoWatchdog", "NoLiveWatchdog",
         "AnswerBeforeRecord", "EarlyJoin", "NoPressTimeout", "PopupBeforeReady",
         "NoReconcile", "MemoryRecord", "ForgetOutcome", "StopFirst", "NoSweep",
         "FixedMark", "TrustStaleId", "SweepActive", "KeepSweepMark", "NoResweep",
         "CloseFailForgotten", "ClearBeforeClose", "AlarmClearedFirst", "NoDeadline",
         "NoStopCheck", "RetryAfterStop", "NoRequestTimeout", "NoFinally", "BounceLoop",
         "AlarmNeverCleared", "NoRefusedSignIn", "AutoResume", "ProbeAnywhere"}

ASSUME /\ Coupons \in 1..3 /\ MaxKills \in Nat /\ MaxFaults \in Nat
       /\ MaxPresses \in 1..2 /\ NTabs \in 2..4 /\ Bug \in Bugs
       /\ Off \subseteq {"UserTabs", "Popup", "Freeze", "TabAway", "Kroger", "Session", "Lifecycle", "LoadFail"}

Tabs == 1..NTabs
Locs == {"none", "signin", "connect", "coupons", "login", "refused", "errpage", "away"}
Marks == {"none", "cur", "pend", "swp", "old"}
Outcomes == {"done", "nothingToClip", "cardFull", "stopped", "needsSignIn", "blocked",
             "failing", "outdated", "noContext", "tabClosed", "interrupted"}
Retryable == Outcomes \ {"done", "nothingToClip", "stopped", "outdated"}
KrogerStates == {"ok", "refusing", "failing", "full", "changed", "noStore"}
Replies == {"clipped", "signedOut", "blocked", "failing", "full", "changed"}
Waiting == {"hello", "clip", "stop"}
LivePhases == {"arm", "record", "open", "keep", "poll", "probe", "access", "context", "list",
               "progress", "clip", "totals", "decide", "close", "settle", "clear"}

NoTab == [loc |-> "none", mark |-> "none", owner |-> "none", active |-> FALSE, frozen |-> FALSE]
RunTab == [loc |-> "signin", mark |-> "cur", owner |-> "ext", active |-> FALSE, frozen |-> FALSE]
NoRun == [on |-> FALSE, tab |-> 0, stop |-> FALSE, out |-> "none"]
NewRun(s) == [on |-> TRUE, tab |-> 0, stop |-> s, out |-> "none"]
NoWorker == [up |-> FALSE, rp |-> "none", ap |-> "none", skipB |-> FALSE, snap |-> {},
             deadTab |-> 0, checking |-> 0]
NoDriver == [phase |-> "none", stop |-> FALSE, out |-> "none", tab |-> 0, todo |-> 0,
             nav |-> 0, cf |-> FALSE]
NoMsg == [hello |-> FALSE, clip |-> 0, stop |-> FALSE]
Clean == [refused |-> FALSE, hidden |-> FALSE, two |-> FALSE, auto |-> FALSE,
          closedUser |-> FALSE, afterStop |-> FALSE, stale |-> FALSE, blind |-> FALSE,
          rescued |-> FALSE]

VARIABLES browser, ext, online, kroger, session, left, idsReset,
          tab, flight, ftab,
          srun, last, sweep, alarm,
          w, d,
          pop, msg, tick, start, others,
          kills, faults, h

worldV == <<browser, ext, online, kroger, session, left, idsReset>>
tabV == <<tab, flight, ftab>>
stoV == <<srun, last, sweep, alarm>>
evtV == <<pop, msg, tick, start, others>>
vars == <<worldV, tabV, stoV, w, d, evtV, kills, faults, h>>

TypeOK ==
    /\ browser \in {"open", "closed"} /\ ext \in {"on", "off"}
    /\ online \in BOOLEAN /\ kroger \in KrogerStates /\ session \in {"in", "lapsed", "out"}
    /\ left \in 0..Coupons /\ idsReset \in BOOLEAN
    /\ \A t \in Tabs : /\ tab[t].loc \in Locs /\ tab[t].mark \in Marks
                       /\ tab[t].owner \in {"none", "ext", "user"}
                       /\ tab[t].active \in BOOLEAN /\ tab[t].frozen \in BOOLEAN
    /\ flight \in {"none", "sent"} \cup Replies /\ ftab \in Tabs \cup {0}
    /\ srun.on \in BOOLEAN /\ srun.tab \in Tabs \cup {0} /\ srun.out \in Outcomes \cup {"none"}
    /\ last \in Outcomes \cup {"none"} /\ sweep \subseteq {"pend", "swp"} /\ alarm \in BOOLEAN
    /\ w.rp \in {"none", "get", "arm", "dsettle", "dquery", "dremove", "ready"}
    /\ w.ap \in {"none", "dsettle", "dquery", "dremove", "bquery", "bremove", "forget", "clear"}
    /\ d.phase \in LivePhases \cup {"none", "crashed", "dead"}
    /\ d.out \in Outcomes \cup {"none"} /\ d.tab \in Tabs \cup {0}
    /\ pop \in {"closed", "hello", "open", "clip", "stop", "noAnswer"}
    /\ msg.clip \in 0..2 /\ start \in {"none", "install", "plain"}

Init ==
    /\ browser = "open" /\ ext = "on" /\ online = TRUE /\ kroger = "ok"
    /\ session \in {"in", "lapsed", "out"} /\ left = Coupons /\ idsReset = FALSE
    /\ tab = [t \in Tabs |-> NoTab] /\ flight = "none" /\ ftab = 0
    /\ srun = NoRun /\ last = "none" /\ sweep = {} /\ alarm = FALSE
    /\ w = NoWorker /\ d = NoDriver
    /\ pop = "closed" /\ msg = NoMsg /\ tick = FALSE /\ start = "install" /\ others = 0
    /\ kills = 0 /\ faults = 0 /\ h = Clean

Up == w.up /\ browser = "open" /\ ext = "on"
Ready == Up /\ w.rp = "ready"
Live == d.phase # "none"
Drive(p) == Up /\ d.phase = p
Idle == Ready /\ w.ap = "none" /\ ~Live /\ w.checking = 0 /\ ~tick
Spend == faults < MaxFaults /\ faults' = faults + 1
Arms == Bug # "NoWatchdog"
Clears == Bug # "AlarmNeverCleared"

Marked(t) == tab[t].loc \in {"signin", "coupons", "refused", "errpage"}
SweepMarks == IF Bug = "FixedMark" THEN {"pend", "swp", "old"} ELSE {"pend", "swp"}
Listed == sweep # {}
Sweepable(t) == /\ Bug # "NoSweep" /\ Marked(t) /\ tab[t].mark \in SweepMarks
                /\ (~tab[t].active \/ Bug = "SweepActive")
Held == {d.tab, w.deadTab, ftab} \cup w.snap
Free == {t \in Tabs : tab[t].loc = "none" /\ t \notin Held}
HitsUser(S) == \E t \in S : tab[t].loc # "none" /\ tab[t].owner = "user"
Shut(T, S) == [t \in Tabs |-> IF t \in S THEN NoTab ELSE T[t]]
Remark(T, from, to) == [t \in Tabs |-> IF T[t].mark = from THEN [T[t] EXCEPT !.mark = to] ELSE T[t]]
Result(r) == IF r.out # "none" THEN r.out ELSE IF r.stop THEN "stopped" ELSE "interrupted"
Hides(o) == h.refused /\ o # "blocked"

Transport(t) ==
    IF tab[t].loc = "none" THEN "tabClosed"
    ELSE IF tab[t].frozen \/ tab[t].loc # "coupons" \/ ~online THEN "interrupted"
    ELSE "none"
Halt ==
    IF kroger = "refusing" THEN "blocked"
    ELSE IF session # "in" THEN "needsSignIn"
    ELSE IF kroger = "failing" THEN "failing"
    ELSE IF kroger = "changed" THEN "outdated"
    ELSE "none"
ReplyOutcome == [signedOut |-> "needsSignIn", blocked |-> "blocked", failing |-> "failing",
                 changed |-> "outdated", full |-> "cardFull"]
ReadResult(t) == IF Transport(t) # "none" THEN Transport(t) ELSE Halt
Hung(t) == Bug = "NoRequestTimeout" /\ t # 0 /\ tab[t].loc # "none" /\ tab[t].frozen
Stale == \/ d.phase \in {"crashed", "dead"}
         \/ d.phase \in {"context", "list", "totals"} /\ Hung(d.tab)
         \/ d.phase = "clip" /\ Hung(d.tab) /\ flight \notin Replies

MemLost == w' = NoWorker /\ d' = NoDriver /\ msg' = NoMsg /\ tick' = FALSE

-----------------------------------------------------------------------------

Wake ==
    /\ ~w.up /\ browser = "open" /\ ext = "on"
    /\ tick \/ msg.hello \/ msg.clip > 0 \/ msg.stop \/ start # "none"
    /\ w' = [NoWorker EXCEPT !.up = TRUE, !.rp = "get", !.skipB = tick]
    /\ alarm' = IF start = "install" THEN (alarm \/ Arms) ELSE alarm
    /\ start' = "none"
    /\ UNCHANGED <<worldV, tabV, srun, last, sweep, d, pop, msg, tick, others, kills, faults, h>>

Get ==
    /\ Up /\ w.rp = "get"
    /\ IF Bug = "AutoResume" /\ srun.on
       THEN /\ w' = [w EXCEPT !.rp = "ready", !.skipB = FALSE]
            /\ d' = [NoDriver EXCEPT !.phase = "arm"]
            /\ alarm' = TRUE
            /\ h' = [h EXCEPT !.auto = TRUE, !.refused = FALSE]
       ELSE LET dead == srun.on /\ Bug # "NoReconcile"
                pending == dead \/ Listed
            IN /\ w' = [w EXCEPT !.rp = "arm", !.skipB = w.skipB /\ dead]
               /\ alarm' = IF pending THEN (alarm \/ Arms) ELSE (alarm /\ ~Clears)
               /\ UNCHANGED <<d, h>>
    /\ UNCHANGED <<worldV, tabV, srun, last, sweep, evtV, kills, faults>>

SettleDead ==
    /\ srun' = NoRun
    /\ last' = Result(srun)
    /\ sweep' = sweep \cup {"pend"}
    /\ tab' = Remark(tab, "cur", "pend")

RArm ==
    /\ Up /\ w.rp = "arm"
    /\ IF srun.on /\ Bug # "NoReconcile"
       THEN /\ SettleDead
            /\ w' = [w EXCEPT !.rp = "dsettle",
                              !.deadTab = IF Bug = "TrustStaleId" THEN srun.tab ELSE 0]
            /\ h' = [h EXCEPT !.hidden = @ \/ Hides(Result(srun))]
       ELSE /\ w' = [w EXCEPT !.rp = "ready"]
            /\ UNCHANGED <<srun, last, sweep, tab, h>>
    /\ UNCHANGED <<worldV, flight, ftab, alarm, d, evtV, kills, faults>>

DeadAwait(f) ==
    /\ Up /\ w[f] = "dsettle"
    /\ w' = [w EXCEPT ![f] = "dquery"]
    /\ UNCHANGED <<worldV, tabV, stoV, d, evtV, kills, faults, h>>

DeadQuery(f) ==
    /\ Up /\ w[f] = "dquery"
    /\ w' = [w EXCEPT ![f] = "dremove",
                      !.snap = {t \in Tabs : Sweepable(t)}
                               \cup (IF w.deadTab # 0 /\ tab[w.deadTab].loc # "none"
                                     THEN {w.deadTab} ELSE {})]
    /\ UNCHANGED <<worldV, tabV, stoV, d, evtV, kills, faults, h>>

DeadRemove(f) ==
    /\ Up /\ w[f] = "dremove"
    /\ w' = [w EXCEPT ![f] = IF f = "rp" THEN "ready" ELSE "none", !.snap = {}, !.deadTab = 0]
    /\ \/ /\ LET shut == Shut(tab, w.snap) IN
                tab' = IF Bug = "NoResweep" THEN Remark(shut, "pend", "old") ELSE shut
          /\ sweep' = IF Bug = "NoResweep" THEN sweep \ {"pend"} ELSE sweep
          /\ flight' = IF ftab \in w.snap THEN "none" ELSE flight
          /\ ftab' = IF ftab \in w.snap THEN 0 ELSE ftab
          /\ h' = [h EXCEPT !.closedUser = @ \/ HitsUser(w.snap)]
          /\ UNCHANGED faults
       \/ /\ Spend
          /\ UNCHANGED <<tabV, sweep, h>>
    /\ UNCHANGED <<worldV, srun, last, alarm, d, evtV, kills>>

-----------------------------------------------------------------------------

OnAlarm ==
    /\ Ready /\ tick /\ w.ap = "none"
    /\ tick' = FALSE
    /\ CASE Live /\ Stale /\ Bug # "NoLiveWatchdog" ->
              /\ d' = NoDriver
              /\ IF srun.on
                 THEN /\ SettleDead
                      /\ w' = [w EXCEPT !.ap = "dsettle",
                                        !.deadTab = IF Bug = "TrustStaleId" THEN srun.tab ELSE 0]
                      /\ h' = [h EXCEPT !.rescued = @ \/ d.phase # "crashed",
                                        !.hidden = @ \/ Hides(Result(srun))]
                      /\ UNCHANGED alarm
                 ELSE /\ h' = [h EXCEPT !.rescued = @ \/ d.phase # "crashed"]
                      /\ w' = [w EXCEPT !.ap = IF Listed THEN "none" ELSE "clear"]
                      /\ alarm' = IF Listed THEN alarm ELSE (alarm /\ ~Clears)
                      /\ UNCHANGED <<srun, last, sweep, tab>>
         [] ~(Live /\ Stale /\ Bug # "NoLiveWatchdog") /\ w.skipB ->
              /\ w' = [w EXCEPT !.skipB = FALSE]
              /\ UNCHANGED <<srun, last, sweep, tab, alarm, d, h>>
         [] ~(Live /\ Stale /\ Bug # "NoLiveWatchdog") /\ ~w.skipB /\ Listed ->
              /\ w' = [w EXCEPT !.ap = "bquery"]
              /\ UNCHANGED <<srun, last, sweep, tab, alarm, d, h>>
         [] Live /\ ~(Stale /\ Bug # "NoLiveWatchdog") /\ ~w.skipB /\ ~Listed ->
              UNCHANGED <<srun, last, sweep, tab, alarm, w, d, h>>
         [] OTHER ->
              /\ w' = [w EXCEPT !.ap = "clear"]
              /\ alarm' = (alarm /\ ~Clears)
              /\ UNCHANGED <<srun, last, sweep, tab, d, h>>
    /\ UNCHANGED <<worldV, flight, ftab, pop, msg, start, others, kills, faults>>

BQuery ==
    /\ Up /\ w.ap = "bquery"
    /\ ~\E t \in Tabs : tab[t].mark \in {"pend", "swp"} /\ tab[t].loc = "connect"
    /\ w' = [w EXCEPT !.ap = "bremove", !.snap = {t \in Tabs : Sweepable(t)}]
    /\ tab' = Remark(tab, "pend", "swp")
    /\ sweep' = IF "pend" \in sweep THEN (sweep \ {"pend"}) \cup {"swp"} ELSE sweep
    /\ UNCHANGED <<worldV, flight, ftab, srun, last, alarm, d, evtV, kills, faults, h>>

BRemove ==
    /\ Up /\ w.ap = "bremove"
    /\ \/ /\ LET shut == Shut(tab, w.snap) IN
                IF Bug = "KeepSweepMark"
                THEN /\ tab' = shut /\ UNCHANGED sweep
                     /\ w' = [w EXCEPT !.ap = "none", !.snap = {}]
                ELSE /\ tab' = Remark(shut, "swp", "old") /\ sweep' = sweep \ {"swp"}
                     /\ w' = [w EXCEPT !.ap = "forget", !.snap = {}]
          /\ flight' = IF ftab \in w.snap THEN "none" ELSE flight
          /\ ftab' = IF ftab \in w.snap THEN 0 ELSE ftab
          /\ h' = [h EXCEPT !.closedUser = @ \/ HitsUser(w.snap)]
          /\ UNCHANGED faults
       \/ /\ Spend
          /\ w' = [w EXCEPT !.ap = "none", !.snap = {}]
          /\ UNCHANGED <<tabV, sweep, h>>
    /\ UNCHANGED <<worldV, srun, last, alarm, d, evtV, kills>>

AForget ==
    /\ Up /\ w.ap = "forget"
    /\ IF ~Live /\ ~srun.on /\ ~Listed
       THEN /\ w' = [w EXCEPT !.ap = "clear"] /\ alarm' = (alarm /\ ~Clears)
       ELSE /\ w' = [w EXCEPT !.ap = "none"] /\ UNCHANGED alarm
    /\ UNCHANGED <<worldV, tabV, srun, last, sweep, d, evtV, kills, faults, h>>

AClear ==
    /\ Up /\ w.ap = "clear"
    /\ w' = [w EXCEPT !.ap = "none"]
    /\ UNCHANGED <<worldV, tabV, stoV, d, evtV, kills, faults, h>>

IdleStop ==
    /\ Idle /\ ~msg.hello /\ msg.clip = 0 /\ ~msg.stop
    /\ MemLost
    /\ UNCHANGED <<worldV, tabV, stoV, pop, start, others, kills, faults, h>>

-----------------------------------------------------------------------------

HandleHello ==
    /\ msg.hello /\ (Ready \/ (Bug = "PopupBeforeReady" /\ Up))
    /\ msg' = [msg EXCEPT !.hello = FALSE]
    /\ pop' = IF pop = "hello" THEN "open" ELSE pop
    /\ h' = [h EXCEPT !.stale = @ \/ (pop = "hello" /\ srun.on /\ ~Live)]
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, tick, start, others, kills, faults>>

Claim ==
    /\ d' = [NoDriver EXCEPT !.phase = "arm"]
    /\ alarm' = IF Bug = "RecordBeforeAlarm" THEN alarm ELSE (alarm \/ Arms)
    /\ srun' = IF Bug = "RecordBeforeAlarm" THEN NewRun(FALSE) ELSE srun
    /\ tab' = IF Bug = "FixedMark"
              THEN [t \in Tabs |-> IF tab[t].mark \in {"pend", "swp", "old"}
                                   THEN [tab[t] EXCEPT !.mark = "cur"] ELSE tab[t]]
              ELSE tab
    /\ idsReset' = FALSE
    /\ pop' = IF Bug = "AnswerBeforeRecord" /\ pop = "clip" THEN "open" ELSE pop
    /\ h' = [h EXCEPT !.refused = FALSE,
                      !.blind = @ \/ (Bug = "AnswerBeforeRecord" /\ pop = "clip")]

HandleClip ==
    /\ Ready /\ msg.clip > 0
    /\ msg' = [msg EXCEPT !.clip = @ - 1]
    /\ IF Live \/ srun.on
       THEN /\ srun.on \/ Bug = "EarlyJoin"
            /\ pop' = IF pop = "clip" THEN "open" ELSE pop
            /\ h' = [h EXCEPT !.blind = @ \/ (pop = "clip" /\ ~srun.on)]
            /\ UNCHANGED <<idsReset, tab, srun, alarm, w, d>>
       ELSE IF Bug = "NonAtomicClaim"
       THEN /\ w' = [w EXCEPT !.checking = @ + 1]
            /\ UNCHANGED <<idsReset, tab, srun, alarm, d, pop, h>>
       ELSE /\ Claim
            /\ UNCHANGED w
    /\ UNCHANGED <<browser, ext, online, kroger, session, left, flight, ftab, last, sweep,
                   tick, start, others, kills, faults>>

ClaimLater ==
    /\ Bug = "NonAtomicClaim" /\ Ready /\ w.checking > 0
    /\ w' = [w EXCEPT !.checking = @ - 1]
    /\ IF Live
       THEN /\ h' = [h EXCEPT !.two = TRUE]
            /\ UNCHANGED <<idsReset, tab, srun, alarm, d, pop>>
       ELSE Claim
    /\ UNCHANGED <<browser, ext, online, kroger, session, left, flight, ftab, last, sweep,
                   msg, tick, start, others, kills, faults>>

HandleStop ==
    /\ Ready /\ msg.stop
    /\ msg' = [msg EXCEPT !.stop = FALSE]
    /\ pop' = IF pop = "stop" THEN "open" ELSE pop
    /\ IF Live
       THEN /\ d' = [d EXCEPT !.stop = TRUE]
            /\ srun' = IF srun.on THEN [srun EXCEPT !.stop = TRUE] ELSE srun
       ELSE UNCHANGED <<d, srun>>
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, tick, start, others, kills, faults, h>>

-----------------------------------------------------------------------------

Decide(o, dd) ==
    /\ d' = [dd EXCEPT !.phase = "decide", !.out = o]
    /\ srun' = IF Bug \in {"ForgetOutcome", "MemoryRecord"} \/ ~srun.on
               THEN srun ELSE [srun EXCEPT !.out = o, !.tab = dd.tab]

Fail(dd) ==
    IF Bug = "NoFinally"
    THEN d' = [dd EXCEPT !.phase = "dead"] /\ UNCHANGED srun
    ELSE Decide("interrupted", dd)

Go(p, dd) == d' = [dd EXCEPT !.phase = p] /\ UNCHANGED srun

UntilStop(p, dd) == IF dd.stop THEN Decide("stopped", dd) ELSE Go(p, dd)

DArm ==
    /\ Drive("arm")
    /\ d' = [d EXCEPT !.phase = "record"]
    /\ IF Bug = "RecordBeforeAlarm"
       THEN alarm' = TRUE /\ UNCHANGED srun
       ELSE /\ srun' = IF Bug = "MemoryRecord" THEN srun ELSE NewRun(d.stop)
            /\ UNCHANGED alarm
    /\ UNCHANGED <<worldV, tabV, last, sweep, w, evtV, kills, faults, h>>

DRecord ==
    /\ Drive("record")
    /\ pop' = IF pop = "clip" /\ Bug # "AnswerBeforeRecord" THEN "open" ELSE pop
    /\ h' = [h EXCEPT !.blind = @ \/ (pop = "clip" /\ Bug # "AnswerBeforeRecord" /\ ~srun.on)]
    /\ UntilStop("open", d)
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, msg, tick, start, others, kills, faults>>

DOpen ==
    /\ Drive("open")
    /\ \/ /\ Free # {}
          /\ LET t == CHOOSE x \in Free : \A y \in Free : x <= y
                 dd == [d EXCEPT !.tab = t, !.nav = @ + 1]
             IN /\ tab' = [tab EXCEPT ![t] = RunTab]
                /\ UntilStop("keep", dd)
          /\ UNCHANGED faults
       \/ /\ Spend /\ Fail(d) /\ UNCHANGED tab
    /\ UNCHANGED <<worldV, flight, ftab, last, sweep, alarm, w, evtV, kills, h>>

DKeep ==
    /\ Drive("keep")
    /\ \/ /\ tab[d.tab].loc = "none" /\ Decide("tabClosed", d) /\ UNCHANGED faults
       \/ /\ tab[d.tab].loc # "none" /\ Spend /\ Fail(d)
       \/ /\ tab[d.tab].loc # "none" /\ UntilStop("poll", d) /\ UNCHANGED faults
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills, h>>

DPoll ==
    /\ Drive("poll")
    /\ LET loc == tab[d.tab].loc IN
       \/ /\ loc # "none" /\ Spend /\ Fail(d) /\ UNCHANGED h
       \/ /\ UNCHANGED <<faults, h>>
          /\ IF loc = "none" THEN Decide("tabClosed", d)
             ELSE IF ~online THEN Decide("interrupted", d)
             ELSE IF loc = "coupons" THEN UntilStop("context", d)
             ELSE IF loc \in {"login", "away"} THEN Go("access", d)
             ELSE IF loc \in {"refused", "errpage"} THEN Go("probe", d)
             ELSE UntilStop("poll", d)
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills>>

DProbe ==
    /\ Drive("probe")
    /\ LET loc == tab[d.tab].loc IN
       \/ /\ loc \notin {"none", "errpage"} /\ Spend /\ Fail(d) /\ UNCHANGED h
       \/ /\ UNCHANGED faults
          /\ h' = [h EXCEPT !.refused = @ \/ loc = "refused"]
          /\ IF loc = "none" THEN Decide("tabClosed", d)
             ELSE IF loc = "errpage" THEN Decide("interrupted", d)
             ELSE IF loc = "refused" /\ Bug = "NoRefusedSignIn" THEN Decide("interrupted", d)
             ELSE IF loc = "refused" \/ Bug = "ProbeAnywhere" THEN Decide("blocked", d)
             ELSE UntilStop("poll", d)
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills>>

DDeadline ==
    /\ Drive("poll") /\ Bug # "NoDeadline" /\ online /\ ~d.stop
    /\ tab[d.tab].loc \in {"signin", "connect", "refused"}
    /\ tab[d.tab].frozen
    /\ Decide("interrupted", d)
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills, faults, h>>

DAccess ==
    /\ Drive("access")
    /\ \/ Spend /\ Fail(d)
       \/ Decide("needsSignIn", d) /\ UNCHANGED faults
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills, h>>

Read(ok) ==
    /\ ~Hung(d.tab)
    /\ LET r == ReadResult(d.tab) IN
       /\ h' = [h EXCEPT !.refused = @ \/ r = "blocked"]
       /\ IF Bug = "StopFirst" /\ d.stop THEN Decide("stopped", d)
          ELSE IF r # "none" THEN Decide(r, d)
          ELSE ok
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills, faults>>

DContext ==
    /\ Drive("context")
    /\ Read(IF kroger = "noStore" THEN Decide("noContext", d) ELSE UntilStop("list", d))

DList ==
    /\ Drive("list")
    /\ Read(
         IF left = 0 THEN Decide("nothingToClip", d)
         ELSE IF d.stop THEN Decide("stopped", d)
         ELSE /\ d' = [d EXCEPT !.phase = "progress", !.todo = left]
              /\ srun' = IF Bug = "MemoryRecord" \/ ~srun.on THEN srun
                         ELSE [srun EXCEPT !.tab = d.tab])

DProgress ==
    /\ Drive("progress")
    /\ IF d.todo = 0
       THEN Go("totals", d) /\ UNCHANGED <<flight, ftab, h>>
       ELSE IF d.stop /\ Bug # "NoStopCheck"
       THEN Decide("stopped", d) /\ UNCHANGED <<flight, ftab, h>>
       ELSE /\ flight' = "sent" /\ ftab' = d.tab
            /\ Go("clip", d)
            /\ h' = [h EXCEPT !.afterStop = @ \/ d.stop]
    /\ UNCHANGED <<worldV, tab, last, sweep, alarm, w, evtV, kills, faults>>

DClip ==
    /\ Drive("clip")
    /\ LET t == d.tab
           gone == tab[t].loc = "none"
           landed == flight \in Replies /\ ~tab[t].frozen
           failed == ~gone /\ ~landed /\ ~Hung(t) /\ Transport(t) # "none"
           retry == Bug = "RetryAfterStop" /\ failed
       IN
       /\ gone \/ landed \/ failed
       /\ h' = [h EXCEPT !.refused = @ \/ (landed /\ ~gone /\ flight = "blocked"),
                         !.afterStop = @ \/ (retry /\ d.stop)]
       /\ flight' = IF retry THEN "sent" ELSE "none"
       /\ ftab' = IF retry THEN t ELSE 0
       /\ UNCHANGED tab
       /\ IF Bug = "StopFirst" /\ d.stop THEN Decide("stopped", d)
          ELSE IF gone THEN Decide("tabClosed", d)
          ELSE IF landed /\ flight = "clipped"
               THEN d' = [d EXCEPT !.phase = "progress", !.todo = @ - 1] /\ UNCHANGED srun
          ELSE IF landed THEN Decide(ReplyOutcome[flight], d)
          ELSE IF retry THEN Go("clip", d)
          ELSE Decide(Transport(t), d)
    /\ UNCHANGED <<worldV, last, sweep, alarm, w, evtV, kills, faults>>

DBounce ==
    /\ Bug = "BounceLoop" /\ Drive("clip")
    /\ flight = "signedOut" /\ tab[d.tab].loc = "coupons" /\ ~tab[d.tab].frozen
    /\ tab' = [tab EXCEPT ![d.tab].loc = "signin"]
    /\ flight' = "none" /\ ftab' = 0
    /\ d' = [d EXCEPT !.phase = "poll", !.nav = @ + 1]
    /\ UNCHANGED <<worldV, stoV, w, evtV, kills, faults, h>>

DTotals ==
    /\ Drive("totals") /\ ~Hung(d.tab)
    /\ LET r == ReadResult(d.tab) IN
       /\ h' = [h EXCEPT !.refused = @ \/ r = "blocked"]
       /\ Decide(IF r = "blocked" THEN "blocked" ELSE "done", d)
    /\ UNCHANGED <<worldV, tabV, last, sweep, alarm, w, evtV, kills, faults>>

Settle(T, cf, next, cu) ==
    /\ srun' = IF Bug = "MemoryRecord" THEN srun ELSE NoRun
    /\ last' = d.out
    /\ sweep' = IF cf /\ Bug # "CloseFailForgotten" THEN sweep \cup {"pend"} ELSE sweep
    /\ tab' = Remark(T, "cur", IF cf /\ Bug # "CloseFailForgotten" THEN "pend" ELSE "old")
    /\ h' = [h EXCEPT !.hidden = @ \/ Hides(d.out), !.closedUser = @ \/ cu]
    /\ d' = [d EXCEPT !.phase = next, !.cf = cf]

DDecide ==
    /\ Drive("decide")
    /\ IF Bug = "AlarmClearedFirst"
       THEN /\ alarm' = FALSE /\ d' = [d EXCEPT !.phase = "clear"]
            /\ UNCHANGED <<srun, last, sweep, tab, h>>
       ELSE IF d.tab # 0 /\ d.out # "tabClosed" /\ Bug # "ClearBeforeClose"
       THEN /\ d' = [d EXCEPT !.phase = "close"]
            /\ UNCHANGED <<srun, last, sweep, tab, alarm, h>>
       ELSE Settle(tab, FALSE, "settle", FALSE) /\ UNCHANGED alarm
    /\ UNCHANGED <<worldV, flight, ftab, w, evtV, kills, faults>>

AfterClose(T, cf, cu) ==
    IF Bug = "ClearBeforeClose"
    THEN /\ tab' = T /\ alarm' = (alarm /\ ~Clears)
         /\ d' = NoDriver
         /\ h' = [h EXCEPT !.closedUser = @ \/ cu]
         /\ UNCHANGED <<srun, last, sweep>>
    ELSE Settle(T, cf, "settle", cu) /\ UNCHANGED alarm

DClose ==
    /\ Drive("close")
    /\ LET t == d.tab IN
       \/ /\ UNCHANGED faults
          /\ flight' = IF ftab = t THEN "none" ELSE flight
          /\ ftab' = IF ftab = t THEN 0 ELSE ftab
          /\ AfterClose(Shut(tab, {t}), FALSE, HitsUser({t}))
       \/ /\ tab[t].loc # "none" /\ Spend
          /\ IF Bug = "NoFinally"
             THEN /\ d' = [d EXCEPT !.phase = "dead"]
                  /\ UNCHANGED <<tab, srun, last, sweep, alarm, h>>
             ELSE AfterClose(tab, TRUE, FALSE)
          /\ UNCHANGED <<flight, ftab>>
    /\ UNCHANGED <<worldV, w, evtV, kills>>

DSettle ==
    /\ Drive("settle")
    /\ IF Bug = "ClearBeforeClose" /\ d.tab # 0
       THEN d' = [d EXCEPT !.phase = "close"] /\ UNCHANGED alarm
       ELSE IF Bug = "AlarmClearedFirst" \/ Listed
       THEN d' = NoDriver /\ UNCHANGED alarm
       ELSE d' = NoDriver /\ alarm' = (alarm /\ ~Clears)
    /\ UNCHANGED <<worldV, tabV, srun, last, sweep, w, evtV, kills, faults, h>>

DClear ==
    /\ Drive("clear")
    /\ IF Bug = "AlarmClearedFirst"
       THEN IF d.tab # 0
            THEN d' = [d EXCEPT !.phase = "close"] /\ UNCHANGED <<srun, last, sweep, tab, h>>
            ELSE Settle(tab, FALSE, "settle", FALSE)
       ELSE d' = NoDriver /\ UNCHANGED <<srun, last, sweep, tab, h>>
    /\ UNCHANGED <<worldV, flight, ftab, alarm, w, evtV, kills, faults>>

DriverStep ==
    \/ DArm \/ DRecord \/ DOpen \/ DKeep \/ DPoll \/ DProbe \/ DAccess \/ DContext \/ DList
    \/ DProgress \/ DClip \/ DBounce \/ DTotals \/ DDecide \/ DClose \/ DSettle \/ DClear

DriverCrash ==
    /\ Up /\ d.phase \in LivePhases /\ Spend
    /\ d' = [d EXCEPT !.phase = "crashed"]
    /\ UNCHANGED <<worldV, tabV, stoV, w, evtV, kills, h>>

-----------------------------------------------------------------------------

Fire ==
    /\ alarm /\ ~tick /\ browser = "open" /\ ext = "on"
    /\ tick' = TRUE
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, pop, msg, start, others, kills, faults, h>>

PopupOpen ==
    /\ "Popup" \notin Off
    /\ pop = "closed" /\ browser = "open" /\ ext = "on"
    /\ pop' = "hello" /\ msg' = [msg EXCEPT !.hello = TRUE]
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, tick, start, others, kills, faults, h>>

PopupClose ==
    /\ "Popup" \notin Off
    /\ pop \in {"open", "noAnswer"}
    /\ pop' = "closed"
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, msg, tick, start, others, kills, faults, h>>

PressClip ==
    /\ pop = "open" /\ ~srun.on /\ online /\ msg.clip < 2
    /\ pop' = "clip" /\ msg' = [msg EXCEPT !.clip = @ + 1]
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, tick, start, others, kills, faults, h>>

PressOther ==
    /\ "Popup" \notin Off
    /\ others < MaxPresses - 1 /\ browser = "open" /\ ext = "on" /\ online /\ msg.clip < 2
    /\ others' = others + 1 /\ msg' = [msg EXCEPT !.clip = @ + 1]
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, pop, tick, start, kills, faults, h>>

RetryPress ==
    /\ pop \in {"closed", "open", "noAnswer"} /\ browser = "open" /\ ext = "on" /\ online
    /\ ~srun.on /\ ~Live /\ last \in Retryable \cup {"none"} /\ msg.clip = 0
    /\ pop' = "clip" /\ msg' = [msg EXCEPT !.clip = 1]
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, tick, start, others, kills, faults, h>>

PressStop ==
    /\ pop = "open" /\ srun.on /\ ~srun.stop /\ ~msg.stop /\ Spend
    /\ pop' = "stop" /\ msg' = [msg EXCEPT !.stop = TRUE]
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, tick, start, others, kills, h>>

NoAnswer ==
    /\ pop \in Waiting /\ Bug # "NoPressTimeout"
    /\ pop' = "noAnswer"
    /\ UNCHANGED <<worldV, tabV, stoV, w, d, msg, tick, start, others, kills, faults, h>>

-----------------------------------------------------------------------------

Freeze(t) ==
    /\ "Freeze" \notin Off
    /\ tab[t].owner = "ext" /\ tab[t].loc \in {"signin", "coupons"} /\ ~tab[t].frozen /\ Spend
    /\ tab' = [tab EXCEPT ![t].frozen = TRUE]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, h>>

Thaw(t) ==
    /\ tab[t].frozen
    /\ tab' = [tab EXCEPT ![t].frozen = FALSE]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

UserClosesTab(t) ==
    /\ tab[t].loc # "none" /\ browser = "open" /\ Spend
    /\ tab' = [tab EXCEPT ![t] = NoTab]
    /\ flight' = IF ftab = t THEN "none" ELSE flight
    /\ ftab' = IF ftab = t THEN 0 ELSE ftab
    /\ UNCHANGED <<worldV, stoV, w, d, evtV, kills, h>>

TabAway(t) ==
    /\ "TabAway" \notin Off
    /\ tab[t].owner = "ext" /\ tab[t].loc = "coupons" /\ Spend
    /\ tab' = [tab EXCEPT ![t].loc = "away"]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, h>>

GoOffline ==
    /\ online /\ Spend /\ online' = FALSE
    /\ UNCHANGED <<browser, ext, kroger, session, left, idsReset, tabV, stoV, w, d, evtV, kills, h>>

GoOnline ==
    /\ ~online /\ online' = TRUE
    /\ UNCHANGED <<browser, ext, kroger, session, left, idsReset, tabV, stoV, w, d, evtV, kills, faults, h>>

KrogerTurns(k) ==
    /\ "Kroger" \notin Off
    /\ kroger = "ok" /\ Spend /\ kroger' = k
    /\ UNCHANGED <<browser, ext, online, session, left, idsReset, tabV, stoV, w, d, evtV, kills, h>>

Relent ==
    /\ kroger # "ok" /\ kroger' = "ok"
    /\ UNCHANGED <<browser, ext, online, session, left, idsReset, tabV, stoV, w, d, evtV, kills, faults, h>>

Lapse(s) ==
    /\ "Session" \notin Off
    /\ session = "in" /\ Spend /\ session' = s
    /\ UNCHANGED <<browser, ext, online, kroger, left, idsReset, tabV, stoV, w, d, evtV, kills, h>>

UserSignsIn ==
    /\ session = "out" /\ browser = "open" /\ session' = "in"
    /\ UNCHANGED <<browser, ext, online, kroger, left, idsReset, tabV, stoV, w, d, evtV, kills, faults, h>>

LandGood(t) ==
    /\ tab[t].loc = "signin" /\ ~tab[t].frozen /\ online /\ browser = "open"
    /\ tab' = [tab EXCEPT ![t].loc = IF kroger = "refusing" THEN "refused"
                                     ELSE IF session = "out" THEN "login" ELSE "connect"]
    /\ session' = IF kroger # "refusing" /\ session = "lapsed" THEN "in" ELSE session
    /\ UNCHANGED <<browser, ext, online, kroger, left, idsReset, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

LoadFails(t) ==
    /\ "LoadFail" \notin Off
    /\ tab[t].owner = "ext" /\ tab[t].loc = "signin" /\ ~tab[t].frozen /\ online /\ Spend
    /\ tab' = [tab EXCEPT ![t].loc = "errpage"]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, h>>

ErrorReloads(t) ==
    /\ tab[t].loc = "errpage" /\ online /\ browser = "open"
    /\ tab' = [tab EXCEPT ![t].loc = "signin"]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

ConnectLands(t) ==
    /\ tab[t].loc = "connect" /\ ~tab[t].frozen /\ browser = "open"
    /\ tab' = [tab EXCEPT ![t].loc = "coupons"]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

Land ==
    /\ flight = "sent" /\ ftab # 0 /\ browser = "open" /\ online
    /\ tab[ftab].loc = "coupons" /\ ~tab[ftab].frozen
    /\ LET r == IF kroger = "refusing" THEN "blocked"
                ELSE IF session # "in" THEN "signedOut"
                ELSE IF kroger = "failing" THEN "failing"
                ELSE IF kroger = "changed" THEN "changed"
                ELSE IF kroger = "full" THEN "full"
                ELSE "clipped"
       IN /\ flight' = r
          /\ left' = IF r = "clipped" /\ left > 0 THEN left - 1 ELSE left
    /\ UNCHANGED <<browser, ext, online, kroger, session, idsReset, tab, ftab, stoV, w, d, evtV, kills, faults, h>>

ResidualSignIn(t) ==
    /\ "UserTabs" \notin Off
    /\ tab[t].owner = "ext" /\ tab[t].loc = "login" /\ browser = "open"
    /\ ~(Live /\ d.tab = t) /\ t \notin w.snap
    /\ tab' = [tab EXCEPT ![t] = [@ EXCEPT !.loc = "coupons", !.owner = "user", !.active = TRUE]]
    /\ session' = "in"
    /\ UNCHANGED <<browser, ext, online, kroger, left, idsReset, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

UserOpens(t) ==
    /\ "UserTabs" \notin Off
    /\ browser = "open" /\ tab[t].loc = "none" /\ t \notin Held
    /\ t # srun.tab \/ idsReset
    /\ ~\E u \in Tabs : tab[u].owner = "user"
    /\ tab' = [tab EXCEPT ![t] = [loc |-> "coupons", mark |-> "old", owner |-> "user",
                                  active |-> TRUE, frozen |-> FALSE]]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

UserLeaves(t) ==
    /\ tab[t].owner = "user" /\ tab[t].active /\ tab[t].mark \in {"none", "old"}
    /\ tab' = [tab EXCEPT ![t].active = FALSE]
    /\ UNCHANGED <<worldV, flight, ftab, stoV, w, d, evtV, kills, faults, h>>

Kill ==
    /\ w.up /\ kills < MaxKills
    /\ kills' = kills + 1
    /\ MemLost
    /\ UNCHANGED <<worldV, tabV, stoV, pop, start, others, faults, h>>

ReloadExt ==
    /\ "Lifecycle" \notin Off
    /\ ext = "on" /\ Spend
    /\ MemLost /\ alarm' = FALSE /\ start' = "install" /\ pop' = "closed"
    /\ UNCHANGED <<worldV, tabV, srun, last, sweep, others, kills, h>>

DisableExt ==
    /\ "Lifecycle" \notin Off
    /\ ext = "on" /\ Spend
    /\ ext' = "off" /\ MemLost /\ pop' = "closed"
    /\ UNCHANGED <<browser, online, kroger, session, left, idsReset, tabV, stoV, start, others, kills, h>>

EnableExt ==
    /\ ext = "off" /\ ext' = "on" /\ start' = "plain"
    /\ UNCHANGED <<browser, online, kroger, session, left, idsReset, tabV, stoV, w, d, pop, msg, tick, others, kills, faults, h>>

BrowserClose ==
    /\ "Lifecycle" \notin Off
    /\ browser = "open" /\ Spend
    /\ browser' = "closed" /\ MemLost /\ pop' = "closed" /\ idsReset' = TRUE
    /\ \E keep \in SUBSET {t \in Tabs : tab[t].loc \notin {"none", "connect"}} :
         tab' = [t \in Tabs |-> IF t \in keep THEN [tab[t] EXCEPT !.frozen = FALSE] ELSE NoTab]
    /\ flight' = "none" /\ ftab' = 0
    /\ UNCHANGED <<ext, online, kroger, session, left, stoV, start, others, kills, h>>

BrowserOpen ==
    /\ browser = "closed" /\ browser' = "open" /\ start' = "plain"
    /\ UNCHANGED <<ext, online, kroger, session, left, idsReset, tabV, stoV, w, d, pop, msg, tick, others, kills, faults, h>>

-----------------------------------------------------------------------------

Reconcile ==
    \/ Get \/ RArm \/ \E f \in {"rp", "ap"} : DeadAwait(f) \/ DeadQuery(f) \/ DeadRemove(f)

AlarmWork == OnAlarm \/ BQuery \/ BRemove \/ AForget \/ AClear

Handlers == HandleHello \/ HandleClip \/ ClaimLater \/ HandleStop

World ==
    \/ \E t \in Tabs : Freeze(t) \/ Thaw(t) \/ UserClosesTab(t) \/ TabAway(t)
                       \/ LandGood(t) \/ ConnectLands(t) \/ ResidualSignIn(t) \/ UserLeaves(t)
                       \/ LoadFails(t) \/ ErrorReloads(t)
                       \/ UserOpens(t)
    \/ GoOffline \/ GoOnline \/ \E k \in KrogerStates \ {"ok"} : KrogerTurns(k)
    \/ Relent \/ \E s \in {"lapsed", "out"} : Lapse(s) \/ UserSignsIn \/ Land

Popup == PopupOpen \/ PopupClose \/ PressClip \/ PressOther \/ RetryPress \/ PressStop \/ NoAnswer

Lifecycle == Kill \/ ReloadExt \/ DisableExt \/ EnableExt \/ BrowserClose \/ BrowserOpen

Next ==
    \/ Wake \/ Reconcile \/ AlarmWork \/ IdleStop \/ Handlers
    \/ DriverStep \/ DDeadline \/ DriverCrash
    \/ Fire \/ Popup \/ World \/ Lifecycle

Fairness ==
    /\ WF_vars(Wake) /\ WF_vars(Reconcile) /\ WF_vars(AlarmWork) /\ WF_vars(Handlers)
    /\ WF_vars(DriverStep) /\ WF_vars(DDeadline) /\ WF_vars(Fire) /\ WF_vars(NoAnswer)
    /\ WF_vars(GoOnline) /\ WF_vars(Relent) /\ WF_vars(BrowserOpen) /\ WF_vars(Land)
    /\ \A t \in Tabs : SF_vars(LandGood(t)) /\ WF_vars(ConnectLands(t))
    /\ SF_vars(RetryPress)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------

OneRunAtATime == ~h.two

OneRunTab == Cardinality({t \in Tabs : tab[t].owner = "ext" /\ tab[t].mark = "cur"}) <= 1

Leftover(t) == tab[t].owner = "ext" /\ tab[t].loc \notin {"none", "login", "away"}

NoTabOutlivesRun == (Idle /\ ~srun.on /\ ~Listed) => \A t \in Tabs : ~Leftover(t)

NeverClosesUsersTab == ~h.closedUser

OneSignInPerRun == d.nav <= 1

NoClipSentAfterStop == ~h.afterStop

RefusalIsShown == ~h.hidden

BlockedMeansRefused == srun.out = "blocked" => h.refused

NoAutomaticRun == ~h.auto

ClaimLeavesTrace == ~h.blind

NoDeadRunOnOpen == ~h.stale

RecordMeansRun == Idle => ~srun.on

QuietWhenIdle == (Idle /\ ~srun.on /\ ~Listed) => ~alarm

WatchdogOnlyForCrashes == ~h.rescued

EveryRunEnds == srun.on ~> (~srun.on \/ ext = "off")

TabsGetClosed == \A t \in Tabs : Leftover(t) ~> (~Leftover(t) \/ ext = "off")

EventuallyClipped ==
    <>[](\/ left = 0 \/ last \in {"stopped", "outdated"}
         \/ (last = "needsSignIn" /\ session = "out") \/ ext = "off")

PressesAnswered == (pop \in Waiting) ~> (pop \notin Waiting)

GoesQuiet == (~srun.on /\ ~Live) ~> (~alarm \/ srun.on \/ Live \/ ext = "off")

-----------------------------------------------------------------------------

Fired(a) ==
    CASE a = "Wake" -> Wake
      [] a = "Get" -> Get
      [] a = "RArm" -> RArm
      [] a = "DeadAwait" -> \E f \in {"rp", "ap"} : DeadAwait(f)
      [] a = "DeadQuery" -> \E f \in {"rp", "ap"} : DeadQuery(f)
      [] a = "DeadRemove" -> \E f \in {"rp", "ap"} : DeadRemove(f)
      [] a = "OnAlarm" -> OnAlarm
      [] a = "Rescue" -> OnAlarm /\ Live /\ d' = NoDriver
      [] a = "BQuery" -> BQuery
      [] a = "BRemove" -> BRemove
      [] a = "AForget" -> AForget
      [] a = "AClear" -> AClear
      [] a = "IdleStop" -> IdleStop
      [] a = "HandleHello" -> HandleHello
      [] a = "HandleClip" -> HandleClip
      [] a = "Join" -> HandleClip /\ (Live \/ srun.on)
      [] a = "HandleStop" -> HandleStop
      [] a = "DArm" -> DArm
      [] a = "DRecord" -> DRecord
      [] a = "DOpen" -> DOpen
      [] a = "DKeep" -> DKeep
      [] a = "DPoll" -> DPoll
      [] a = "DProbe" -> DProbe
      [] a = "DDeadline" -> DDeadline
      [] a = "DAccess" -> DAccess
      [] a = "DContext" -> DContext
      [] a = "DList" -> DList
      [] a = "DProgress" -> DProgress
      [] a = "DClip" -> DClip
      [] a = "DTotals" -> DTotals
      [] a = "DDecide" -> DDecide
      [] a = "DClose" -> DClose
      [] a = "CloseFails" -> DClose /\ d'.cf
      [] a = "DSettle" -> DSettle
      [] a = "DClear" -> DClear
      [] a = "ChromeFails" -> DriverStep /\ faults' > faults /\ d'.out = "interrupted"
      [] a = "DriverCrash" -> DriverCrash
      [] a = "Fire" -> Fire
      [] a = "PopupOpen" -> PopupOpen
      [] a = "PopupClose" -> PopupClose
      [] a = "PressClip" -> PressClip
      [] a = "PressOther" -> PressOther
      [] a = "RetryPress" -> RetryPress
      [] a = "PressStop" -> PressStop
      [] a = "NoAnswer" -> NoAnswer
      [] a = "Freeze" -> \E t \in Tabs : Freeze(t)
      [] a = "Thaw" -> \E t \in Tabs : Thaw(t)
      [] a = "UserClosesTab" -> \E t \in Tabs : UserClosesTab(t)
      [] a = "TabAway" -> \E t \in Tabs : TabAway(t)
      [] a = "LandGood" -> \E t \in Tabs : LandGood(t)
      [] a = "ConnectLands" -> \E t \in Tabs : ConnectLands(t)
      [] a = "LoadFails" -> \E t \in Tabs : LoadFails(t)
      [] a = "ErrorReloads" -> \E t \in Tabs : ErrorReloads(t)
      [] a = "ResidualSignIn" -> \E t \in Tabs : ResidualSignIn(t)
      [] a = "UserOpens" -> \E t \in Tabs : UserOpens(t)
      [] a = "UserLeaves" -> \E t \in Tabs : UserLeaves(t)
      [] a = "GoOffline" -> GoOffline
      [] a = "GoOnline" -> GoOnline
      [] a = "KrogerTurns" -> \E k \in KrogerStates \ {"ok"} : KrogerTurns(k)
      [] a = "Relent" -> Relent
      [] a = "Lapse" -> \E s \in {"lapsed", "out"} : Lapse(s)
      [] a = "UserSignsIn" -> UserSignsIn
      [] a = "Land" -> Land
      [] a = "Kill" -> Kill
      [] a = "ReloadExt" -> ReloadExt
      [] a = "DisableExt" -> DisableExt
      [] a = "EnableExt" -> EnableExt
      [] a = "BrowserClose" -> BrowserClose
      [] a = "BrowserOpen" -> BrowserOpen
      [] a = "IdReused" -> \E t \in Tabs : UserOpens(t) /\ t = srun.tab
      [] OTHER -> FALSE

NotYetSeen == last # Target

NeverFires == [][~Fired(Target)]_vars

=============================================================================
