package intent

import (
	"strings"
	"testing"
)

// Benchmarks deliberately use the same public APIs as a hook. No disk,
// service or Node process is involved in the measured section.
func BenchmarkDeriveTurnSignals(b *testing.B) {
	for _, tc := range []struct{ name, text string }{
		{"normal", "请帮我修复 src/api.go 的超时问题，并补上回归测试。"},
		{"long", strings.Repeat("请在检查每个组件后保留全部证据。\n", 120) + "不要派发子智能体。" + strings.Repeat("独立检查每个修复。\n", 40)},
	} {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				_ = DeriveTurnSignals(tc.text, nil)
			}
		})
	}
}

func BenchmarkResolveSubagentPolicyDelta(b *testing.B) {
	for _, tc := range []struct{ name, text string }{
		{"small", "请修复文件，禁止调用子代理。"},
		{"repeated", strings.Repeat("do not allow subagents ", 1024)},
	} {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				_ = ResolveSubagentPolicyDelta(tc.text)
			}
		})
	}
}
