package policy

import (
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestReviewBoundaries(t *testing.T) {
	record := Object{"reviewRequested": true, "reviewRequestedBaselineValid": true, "reviewRequestedMinStep": 3}
	approval := Object{"stepIdx": 2, "verdict": Object{"status": "pass"}}
	dispatch := Object{"stepIdx": 4, "createdAtMs": 50, "subagentIds": []string{"abcde"}}
	tail := Object{"researchDispatchesSinceUserInput": []Object{approval, dispatch}}
	if got := review(record, tail, nil); got.state != "awaiting_reply" || got.ledger["targetSubagentId"] != "abcde" {
		t.Fatal(got)
	}
	dispatch["verdict"] = Object{"status": "pass"}
	ok := review(record, tail, Object{"latestSourceEditStep": 3, "latestSourceEditTs": 40})
	if ok.state != "passed" || ok.ledger["reviewCompleted"] != true {
		t.Fatal(ok)
	}
	after := review(ok.ledger, tail, Object{"latestSourceEditStep": 5, "latestSourceEditTs": 80})
	if after.state != "stale_after_edit" || after.ledger["reviewCompleted"] == true || p.Int(after.ledger["reviewRequestedMinStep"]) != 6 {
		t.Fatal(after)
	}
	if v := review(after.ledger, tail, nil); v.state != "stale_after_edit" {
		t.Fatal(v)
	}
	if v := review(record, tail, Object{"latestSourceEditTs": 60}); v.state != "stale_after_edit" {
		t.Fatal(v)
	}
	if record["reviewCompleted"] != nil {
		t.Error("mutated input")
	}
}
func TestReviewAmbiguityNeverPasses(t *testing.T) {
	d := Object{"stepIdx": 5, "verdict": Object{"status": "pass"}}
	tail := Object{"researchDispatchesSinceUserInput": []Object{d}}
	rec := Object{"reviewRequested": true, "reviewRequestedBaselineValid": false, "reviewRequestedMinStep": 4}
	if r := review(rec, tail, Object{"latestSourceEditTs": 8}); r.state != "unverified_version" {
		t.Error(r)
	}
	rec["requestRecoveryFailed"] = true
	if r := review(rec, tail, nil); r.state != "request_unrecoverable" {
		t.Error(r)
	}
	delete(rec, "requestRecoveryFailed")
	d["hookDenied"] = true
	if r := review(rec, tail, nil); r.state != "requested" {
		t.Error(r)
	}
	if r := review(rec, nil, nil); r.state != "unknown_transcript" {
		t.Error(r)
	}
}
