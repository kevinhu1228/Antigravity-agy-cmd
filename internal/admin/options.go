package admin

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
)

const usage = `usage: setup-auto-router.mjs [-h] [--install | --remove | --status | --tier | --sync-check]
  [--auto-retry VALUE] [--retry-scope {smart,all_failures,goal_only}] [--plan-tier {free,paid}]
  [--boost {on,off}] [--boost-after-plan-approval {on,off}] [--pre-plan-review {on,off}]
  [--free-plan-review {on,off}] [--light-executor {off,plan_approved,auto}]
  [--light-executor-model {flash,flash_lite,same_low}] [--delivery-test-gate {on,off}] [--delivery-test-cmd CMD]
  [--integrity-guard {on,off}] [--strict-delivery {on,off}]
  [--repro-before-fix {on,off}] [--anti-bloat-guard {on,off}]
  [--confirm-requirements {on,off}] [--external-review {on,off}] [--external-reviewer {auto,codex,claude,orca}]
  [--external-review-effort {max,default,codex_63_ultra}]
  [--free-fallback {on,off}] [--plan-fallback {on,off}] [--auto-update-check {on,off}]
  [--auto-update-install {on,off}] [--update-source {auto,official,cn}] [--reset-stats]
  [--standalone] [--config-dir DIR] [--state-dir DIR] [--json]`

type options struct {
	action             string
	asJSON, standalone bool
	config, state      string
	values             map[string]string
}

const toggle = "on off"

type option struct{ key, choices string }

// Parsing is confined to the CLI role. Option values map directly to the
// public settings keys, so HTTP, MCP and this command share one validator.
func optionTable() map[string]option {
	return map[string]option{
		"--auto-retry": {"autoRetry", ""}, "--retry-scope": {"autoRetryScope", "smart all_failures goal_only"},
		"--plan-tier": {"planTier", "free paid"}, "--boost": {"boostEnabled", toggle},
		"--boost-after-plan-approval": {"boostAfterPlanApproval", toggle}, "--pre-plan-review": {"prePlanReviewEnabled", toggle},
		"--free-plan-review": {"freePlanReviewEnabled", toggle}, "--light-executor": {"lightExecutorMode", "off plan_approved auto"},
		"--light-executor-model": {"lightExecutorModel", "flash flash_lite same_low"}, "--delivery-test-gate": {"deliveryTestGateEnabled", toggle},
		"--delivery-test-cmd": {"deliveryTestCommand", ""}, "--integrity-guard": {"integrityGuardEnabled", toggle},
		"--strict-delivery": {"strictDeliveryMode", toggle}, "--repro-before-fix": {"reproBeforeFixEnabled", toggle},
		"--anti-bloat-guard": {"antiBloatGuardEnabled", toggle}, "--confirm-requirements": {"confirmRequirementsEnabled", toggle},
		"--external-review": {"externalReviewEnabled", toggle}, "--external-reviewer": {"externalReviewer", "auto codex claude orca"},
		"--external-review-effort": {"externalReviewEffort", "max default codex_63_ultra"},
		"--free-fallback": {"freeFallbackEnabled", toggle},
		"--plan-fallback": {"planFallbackEnabled", toggle}, "--auto-update-check": {"autoUpdateCheck", toggle},
		"--auto-update-install": {"autoUpdateInstall", toggle}, "--update-source": {"updateSource", "auto official cn"},
		"--config-dir": {"config", ""}, "--state-dir": {"state", ""},
	}
}

func parse(argv []string) (options, error) {
	opt := options{values: make(map[string]string)}
	life := []string{"--install", "--remove", "--status", "--tier", "--sync-check"}
	flags := map[string]bool{}
	table := optionTable()
	for i := 0; i < len(argv); i++ {
		raw := argv[i]
		if raw == "--help" || raw == "-h" {
			return options{action: "--help"}, nil
		}
		flag, val, inline := strings.Cut(raw, "=")
		if slices.Contains(life, flag) || flag == "--json" || flag == "--standalone" || flag == "--reset-stats" {
			if inline {
				return opt, fmt.Errorf("argument %s: ignored explicit argument '%s'", flag, val)
			}
			flags[flag] = true
			continue
		}
		spec, ok := table[flag]
		if !ok {
			return opt, fmt.Errorf("unrecognized arguments: %s", raw)
		}
		if !inline {
			i++
			if i == len(argv) || argv[i] == "-h" || (strings.HasPrefix(argv[i], "--") && len(argv[i]) > 2) {
				return opt, fmt.Errorf("argument %s: expected one argument", flag)
			}
			val = argv[i]
		}
		if choices := strings.Fields(spec.choices); len(choices) != 0 && !slices.Contains(choices, val) {
			return opt, fmt.Errorf("argument %s: invalid choice: '%s' (choose from %s)", flag, val, strings.Join(choices, ", "))
		}
		switch flag {
		case "--config-dir":
			opt.config = val
		case "--state-dir":
			opt.state = val
		default:
			opt.values[flag] = val
		}
	}
	for _, flag := range life {
		if flags[flag] {
			if opt.action != "" {
				return opt, fmt.Errorf("argument %s: not allowed with argument %s", flag, opt.action)
			}
			opt.action = flag
		}
	}
	opt.asJSON = flags["--json"]
	opt.standalone = flags["--standalone"]
	if flags["--reset-stats"] {
		opt.values["--reset-stats"] = "on"
	}
	if opt.action == "" && len(opt.values) == 0 {
		return opt, fmt.Errorf("请至少指定一项操作（如 --tier / --status / --install / --auto-retry / --plan-tier / --boost / --reset-stats）")
	}
	return opt, nil
}

func retry(raw string) (string, int, error) {
	v := strings.ToLower(strings.TrimSpace(raw))
	switch v {
	case "off", "0", "false", "none", "disable", "disabled", "关闭", "不重试", "不用重试":
		return "off", 0, nil
	case "infinite", "inf", "forever", "unlimited", "-1", "无限", "一直", "一直重试":
		return "infinite", 0, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return "", 0, fmt.Errorf("无效的 --auto-retry 值 '%s'（可选：off / 0 / 1..%d / infinite）", raw, settings.MaxRetryMax)
	}
	if n == 0 {
		return "off", 0, nil
	}
	if n < settings.MinRetryMax || n > settings.MaxRetryMax {
		return "", 0, fmt.Errorf("重试次数需在 %d..%d 之间（收到：%d）", settings.MinRetryMax, settings.MaxRetryMax, n)
	}
	return "count", n, nil
}

func (opt options) patch() (map[string]any, error) {
	if opt.values["--plan-tier"] == "free" && opt.values["--boost"] == "on" {
		return nil, fmt.Errorf("免费版模式（--plan-tier free）下不能开启 --boost on，以防触发权限报错。")
	}
	patch := map[string]any{}
	if v, ok := opt.values["--auto-retry"]; ok {
		mode, n, err := retry(v)
		if err != nil {
			return nil, err
		}
		patch["autoRetryMode"] = mode
		if n > 0 {
			patch["autoRetryMax"] = n
		}
	}
	table := optionTable()
	for flag, value := range opt.values {
		switch flag {
		case "--auto-retry":
			continue
		case "--reset-stats":
			patch["resetStats"] = true
		case "--delivery-test-cmd":
			check := command.Inspect(value)
			if !check.OK {
				return nil, fmt.Errorf("%s", check.Error)
			}
			patch["deliveryTestCommand"] = check.Normalized
		default:
			spec := table[flag]
			if spec.choices == toggle {
				patch[spec.key] = value == "on"
			} else {
				patch[spec.key] = value
			}
		}
	}
	return patch, nil
}
