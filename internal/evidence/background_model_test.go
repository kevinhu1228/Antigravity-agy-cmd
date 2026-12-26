package evidence_test

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
)

type receiptObject = map[string]any

// This specification sees only host observations, never a cache or a parsed
// result. A failure is absorbing for one dispatch. An explicit running snapshot
// can withdraw an apparent success. Missing observations preserve known facts.
// m = missing, t = truncated window, r = running, u = incomplete completion,
// q = quoted exit line, p = trusted pass, f = trusted failure.
// a = unknown adapter state. It describes a gap in this observation, not
// a cached task result. It cannot replace a known receipt.
func receiptSpec(failed bool, trace string) string {
	if failed {
		return "failed"
	}
	status := "waiting"
	for _, char := range trace {
		switch char {
		case 'f':
			return "failed"
		case 'p':
			status = "passed"
		case 'u', 'q':
			status = "unknown"
		case 'r':
			status = "waiting"
		case 't', 'm', 'a':
			if status == "waiting" || status == "outside" || status == "unreadable" {
				switch char {
				case 'a':
					status = "unreadable"
				case 'm':
					status = "waiting"
				case 't':
					status = "outside"
				}
			}
		}
	}
	return status
}

func hostObservation(code rune) receiptObject {
	switch code {
	case 'm':
		return nil
	case 't':
		return receiptObject{"truncated": true}
	case 'a':
		return receiptObject{"adapter": receiptObject{"states": receiptObject{"toolReceipts": "unknown"}}}
	case 'r':
		return receiptObject{"stepsByIndex": receiptObject{"7": receiptObject{"status": "RUNNING"}}}
	}
	body := map[rune]string{
		'u': "output cut off",
		'q': "stdout follows\nCommand exited with code 0.",
		'p': "Duration: 42s\nCommand exited with code 0.\n\nCommand output:\nprivate-body",
		'f': "Command exited with code 1.\n\nCommand output:\nprivate-body",
	}[code]
	return receiptObject{"taskResultsByStepIdx": receiptObject{"7": receiptObject{"text": body}}}
}

func observeDispatch(t *testing.T, failed bool, trace string, background bool) string {
	event := receiptObject{"kind": "cmd", "tool": "run_command", "stepIdx": 7, "cmd": "node --test",
		"failed": failed, "terminal": failed, "isVerify": true, "backgroundRunning": background && !failed, "pending": !failed}
	events := []receiptObject{event}
	got := evidence.Reconcile(events, nil, nil)
	var cache receiptObject
	for _, code := range trace {
		got = evidence.Reconcile(events, hostObservation(code), cache)
		// Only persisted JSON survives the next fresh hook process.
		b, err := json.Marshal(got.Cache)
		if err != nil || bytes.Contains(b, []byte("private-body")) {
			t.Fatalf("invalid persisted cache after %q: %s (%v)", trace, b, err)
		}
		cache = nil
		if err = json.Unmarshal(b, &cache); err != nil {
			t.Fatal(err)
		}
	}
	// An unresolved foreground callback remains in the journal. Background
	// placeholders and an explicit running step are excluded until resolved.
	pending := !background && len(got.Events) == 1 && got.Events[0]["pending"] == true
	if pending && (got.Events[0]["terminal"] != false || got.Events[0]["failed"] == true) {
		t.Fatalf("pending command fabricated a terminal receipt after %q: %+v", trace, got)
	}
	if len(got.Events) == 0 || pending {
		if !background && !pending && !strings.HasSuffix(trace, "r") {
			t.Fatalf("unresolved foreground event disappeared after %q: %+v", trace, got)
		}
		switch {
		case got.Unknown == 1 && got.OutOfWindow == 0:
			return "unreadable"
		case got.Unknown == 0 && got.OutOfWindow == 1:
			return "outside"
		case got.Unknown == 0 && got.OutOfWindow == 0:
			return "waiting"
		}
	}
	if len(got.Events) == 1 && got.OutOfWindow == 0 {
		e := got.Events[0]
		switch {
		case e["failed"] == true && got.Unknown == 0:
			return "failed"
		case e["terminal"] == true && got.Unknown == 0:
			return "passed"
		case e["terminal"] == false && got.Unknown == 1:
			return "unknown"
		}
	}
	t.Fatalf("inconsistent receipt after %q: %+v", trace, got)
	return ""
}

const observations = "mtruqpfa"

func TestBoundedBackgroundModel(t *testing.T) {
	boundedReceipts(t, false, 8403)
}

func TestBoundedUnknownAdapterModel(t *testing.T) {
	boundedReceipts(t, true, 5640)
}

func boundedReceipts(t *testing.T, unknown bool, count int) {
	// Breadth first gives a shortest counterexample without a search tool.
	// A terminal failure is the same initial event for both dispatch types.
	cases := []struct{ failed, background bool }{{true, true}, {false, true}, {false, false}}
	traces, checked := []string{""}, 0
	for depth := 0; depth <= 4; depth++ {
		var longer []string
		for _, trace := range traces {
			if depth < 4 {
				for _, code := range observations {
					longer = append(longer, trace+string(code))
				}
			}
			if strings.Contains(trace, "a") != unknown {
				continue
			}
			for _, initial := range cases {
				want := receiptSpec(initial.failed, trace)
				if got := observeDispatch(t, initial.failed, trace, initial.background); got != want {
					t.Fatalf("initial=%+v observations=%q got %s want %s", initial, trace, got, want)
				}
				checked++
			}
		}
		traces = longer
	}
	if checked != count {
		t.Fatalf("unexpected search size %d", checked)
	}
	t.Logf("checked %d histories, one dispatch with 0–4 observations", checked)
}

func FuzzBackgroundHistories(f *testing.F) {
	f.Add(false, []byte{2, 0, 1, 4, 5, 6, 5})
	f.Add(true, []byte{5, 2, 0, 3, 1})
	f.Add(false, []byte{7, 1, 2, 7, 5, 7, 6, 7})
	f.Fuzz(func(t *testing.T, failed bool, input []byte) {
		trace := make([]byte, min(40, len(input)))
		for i := range trace {
			trace[i] = observations[int(input[i])%len(observations)]
		}
		want := receiptSpec(failed, string(trace))
		if got := observeDispatch(t, failed, string(trace), true); got != want {
			t.Fatalf("initial failure=%t observations=%q got %s want %s", failed, trace, got, want)
		}
	})
}
