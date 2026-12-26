package admin

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
)

const (
	pluginName  = "agy-cmd"
	ruleName    = "agy-auto-router.md"
	receiptName = ".agy-cmd-standalone-files.json"
)

type object = map[string]any

func expand(value string) string {
	v := strings.TrimSpace(value)
	if v == "~" || strings.HasPrefix(v, "~/") || strings.HasPrefix(v, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			if v == "~" {
				return home
			}
			return filepath.Join(home, v[2:])
		}
	}
	return v
}

func resolveDirs(opt options) (string, string, error) {
	cfg := fsx.ConfigDir()
	var err error
	if opt.config != "" {
		cfg, err = filepath.Abs(expand(opt.config))
	}
	if err != nil {
		return "", "", err
	}
	if cfg == "" {
		return "", "", errors.New("无法确定配置目录")
	}
	if info, err := os.Stat(cfg); err == nil && !info.IsDir() {
		return "", "", fmt.Errorf("目标根路径已存在且不是目录：%s", cfg)
	}
	state := fsx.StateDir()
	if opt.state != "" {
		state, err = filepath.Abs(expand(opt.state))
	} else {
		for _, key := range []string{"AGY_CMD_STATE_DIR", "PLUGIN_DATA"} {
			value := strings.TrimSpace(os.Getenv(key))
			if value == "" {
				continue
			}
			if value != expand(value) {
				state, err = filepath.Abs(expand(value))
				if key == "PLUGIN_DATA" && strings.EqualFold(filepath.Base(filepath.Dir(state)), "plugin_data") && !strings.EqualFold(filepath.Base(state), pluginName) {
					state = filepath.Join(filepath.Dir(state), pluginName)
				}
			}
			break
		}
	}
	return cfg, state, err
}

func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
func exists(path string) bool { _, err := os.Lstat(path); return err == nil }

// Since Go 1.23 a Windows junction has ModeIrregular, so EvalSymlinks
// leaves the final junction unresolved or fails at an intermediate one.
// Resolve only that case, without changing process-wide GODEBUG settings.
func canonical(path string) (string, error) {
	actual, err := filepath.EvalSymlinks(path)
	if runtime.GOOS != "windows" || (err == nil && !symlink(actual)) {
		return actual, err
	}
	if _, err := os.Stat(path); err != nil {
		return "", err
	}
	for dir := path; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		info, err := os.Lstat(dir)
		if err != nil || info.Mode()&os.ModeIrregular == 0 {
			continue
		}
		target, err := os.Readlink(dir)
		if err != nil {
			return "", err
		}
		suffix, err := filepath.Rel(dir, path)
		if err != nil {
			return "", err
		}
		path = filepath.Join(target, suffix)
		dir = target
	}
	return filepath.EvalSymlinks(path)
}

func real(path string) string {
	if actual, err := canonical(path); err == nil {
		return actual
	}
	return filepath.Clean(path)
}
func same(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	a, b = real(a), real(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}
func safeRegular(path string) bool {
	st, err := os.Lstat(path)
	return err == nil && st.Mode().IsRegular() && st.Size() > 0
}

func readObject(path string) (object, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	dec := json.NewDecoder(bytes.NewReader(data))
	// Host config can contain other plugins' identifiers outside exact float64 range.
	dec.UseNumber()
	var raw any
	if err := dec.Decode(&raw); err != nil {
		return nil, err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return nil, errors.New("trailing JSON data")
	}
	obj, _ := raw.(object)
	return obj, nil
}

func saveJSON(path string, data any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(data); err != nil {
		return err
	}
	return fsx.WriteAtomic(path, buf.Bytes())
}

func revision(s settings.Settings) string {
	// Struct field order must not affect the existing stable, recursive key hash.
	var sorted object
	raw, _ := json.Marshal(s)
	_ = json.Unmarshal(raw, &sorted)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(sorted)
	digest := sha256.Sum256(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
	return hex.EncodeToString(digest[:8])
}

func editableConfig(file string) (object, error) {
	if info, err := os.Lstat(file); err == nil && !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s 不是普通文件，已保留原配置。", file)
	}
	config, err := readObject(file)
	switch {
	case errors.Is(err, os.ErrNotExist):
		config = object{}
	case err != nil:
		return nil, fmt.Errorf("无法解析 %s（为避免损坏配置已中止）：%w", file, err)
	case config == nil:
		return nil, fmt.Errorf("%s 根节点不是 JSON 对象。", file)
	}
	if config["plugins"] == nil {
		config["plugins"] = object{}
	} else if _, ok := config["plugins"].(object); !ok {
		return nil, fmt.Errorf("%s 中 plugins 不是 JSON 对象，已保留原配置。", file)
	}
	return config, nil
}

func (c *cli) setEnabled(enabled bool) error {
	file := filepath.Join(c.cfg, "config.json")
	return fsx.WithLock(filepath.Join(c.cfg, ".agy-cmd-config.lock"), time.Second, 2*time.Second, func() error {
		config, err := editableConfig(file)
		if err != nil {
			return err
		}
		plugins := config["plugins"].(object)
		entry, _ := plugins[pluginName].(object)
		if entry == nil {
			entry = object{}
		}
		entry["enabled"] = enabled
		plugins[pluginName] = entry
		return saveJSON(file, config)
	})
}

func (c *cli) enabled() (bool, string) {
	file := filepath.Join(c.cfg, "config.json")
	config, err := readObject(file)
	if errors.Is(err, os.ErrNotExist) {
		return true, ""
	}
	if err != nil {
		return true, fmt.Sprintf("config.json 解析失败（%s）：%v", file, err)
	}
	if config == nil {
		return true, "config.json 根节点不是 JSON 对象（" + file + "）"
	}
	plugins, _ := config["plugins"].(object)
	entry, _ := plugins[pluginName].(object)
	if b, ok := entry["enabled"]; ok {
		return b != false && b != nil && b != "" && b != json.Number("0"), ""
	}
	return true, ""
}
