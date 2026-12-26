package settings

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

type Error struct {
	Status    int
	Code      string
	Retryable bool
	Message   string
}

func (e *Error) Error() string { return e.Message }

func corrupt(detail string) error {
	return &Error{Status: 409, Code: "SETTINGS_CORRUPT", Message: "Settings file " + detail + "; existing file preserved."}
}

func load(dir string) (map[string]any, error) {
	path := filepath.Join(dir, "settings.json")
	for attempt := 0; ; attempt++ {
		data, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		data = bytes.TrimSpace(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")))
		if attempt < 3 && ((err == nil && len(data) == 0) || fsx.WindowsSharingError(err) || errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EBUSY)) {
			time.Sleep(time.Duration(attempt+1) * 8 * time.Millisecond)
			continue
		}
		if err != nil {
			return nil, corrupt("could not be parsed (" + err.Error() + ")")
		}
		if len(data) == 0 {
			return nil, corrupt("is empty or unreadable")
		}
		var raw map[string]any
		if err := json.Unmarshal(data, &raw); err != nil {
			var mismatch *json.UnmarshalTypeError
			if errors.As(err, &mismatch) {
				return nil, corrupt("root must be a JSON object")
			}
			return nil, corrupt("could not be parsed (" + err.Error() + ")")
		}
		if raw == nil {
			return nil, corrupt("root must be a JSON object")
		}
		// A raw file with no version predates v3. Normalize called on a new
		// in-memory object has no such implication.
		if _, exists := raw["version"]; !exists {
			raw["version"] = 0
		}
		return raw, nil
	}
}

// Read falls back to free-tier defaults on errors and never writes to disk.
func Read(dir string) Settings {
	s, _ := ReadStrict(dir)
	return s
}

func ReadStrict(dir string) (Settings, error) {
	raw, err := load(dir)
	if raw == nil {
		return Default(), err
	}
	return Normalize(raw), nil
}

func timestamp() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func waitTime() time.Duration {
	if value, ok := os.LookupEnv("AGY_CMD_SETTINGS_LOCK_WAIT_MS"); ok {
		if n := number(value); n >= 0 && n < math.MaxInt64/float64(time.Millisecond) {
			return time.Duration(n) * time.Millisecond
		}
	}
	return time.Second
}

// All writers share the Node lock and re-read the latest file under it.
// A callback can decline to write, e.g. a star already resolved elsewhere.
func transact(dir string, fn func(*Settings, map[string]any) (bool, error)) (Settings, error) {
	var s Settings
	err := fsx.WithLock(filepath.Join(dir, ".settings.lock"), waitTime(), 2*time.Second, func() error {
		raw, err := load(dir)
		if err != nil {
			return err
		}
		s = Normalize(raw)
		save, err := fn(&s, raw)
		if err != nil || !save {
			return err
		}
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetIndent("", "  ")
		enc.SetEscapeHTML(false)
		if err := enc.Encode(s); err != nil {
			return err
		}
		return fsx.WriteAtomic(filepath.Join(dir, "settings.json"), buf.Bytes())
	})
	if errors.Is(err, fsx.ErrLockTimeout) {
		return Settings{}, &Error{Status: 503, Code: "SETTINGS_LOCK_TIMEOUT", Retryable: true, Message: "Settings file is busy (lock timeout); please retry."}
	}
	return s, err
}

// Migrate rewrites only existing pre-v3 files. Re-installing the plugin
// must never mark onboarding complete or reset retry statistics.
func Migrate(dir string) error {
	if _, err := os.Stat(filepath.Join(dir, "settings.json")); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	_, err := transact(dir, func(_ *Settings, raw map[string]any) (bool, error) {
		version, isNumber := raw["version"].(float64)
		current := isNumber && version >= Version && math.Trunc(version) == version
		return raw != nil && !current, nil
	})
	return err
}

// RecordRetry accepts the Stop event's timestamp so the retry decision and
// the panel counter agree even when another writer holds the settings lock.
func RecordRetry(dir, convID string, nowISO ...string) error {
	var at string
	if len(nowISO) != 0 {
		at = nowISO[0]
	}
	if at == "" {
		at = timestamp()
	}
	_, err := transact(dir, func(s *Settings, _ map[string]any) (bool, error) {
		s.Stats = Stats{TotalAutoRetries: s.Stats.TotalAutoRetries + 1, LastAutoRetryAt: at, LastAutoRetryConvID: bounded(convID, 36)}
		return true, nil
	})
	return err
}

// ClaimOnboarding atomically grants the first eligible SessionStart the right
// to display the reminder. A failed write never counts as a successful claim.
func ClaimOnboarding(dir, now string) (bool, error) {
	claimed := false
	_, err := transact(dir, func(s *Settings, _ map[string]any) (bool, error) {
		if s.ConfiguredByUser || s.OnboardingShown {
			return false, nil
		}
		if now == "" {
			now = timestamp()
		}
		s.OnboardingShown = true
		s.UpdatedAt = now
		claimed = true
		return true, nil
	})
	return claimed && err == nil, err
}

func UpdateAutoState(dir string, patch map[string]any) (AutoUpdateState, error) {
	if dir == "" || patch == nil {
		return AutoUpdateState{}, fmt.Errorf("missing state directory or update patch")
	}
	s, err := transact(dir, func(s *Settings, raw map[string]any) (bool, error) {
		state, ok := raw["autoUpdateState"].(map[string]any)
		if !ok {
			state = make(map[string]any)
		}
		for k, v := range patch {
			state[k] = v
		}
		s.AutoUpdateState = normalizeAutoState(state)
		return true, nil
	})
	return s.AutoUpdateState, err
}
