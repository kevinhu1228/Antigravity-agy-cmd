package settings

const starThreshold = 3

func starPayload(s Settings) map[string]any {
	v := s.StarPrompt
	total := s.Stats.TotalAutoRetries
	show := v.State == "pending" && total >= starThreshold
	var reason, triggered, resolved any
	if show {
		reason = "auto_retry_milestone"
	}
	if v.TriggeredAt != nil {
		triggered = *v.TriggeredAt
	}
	if v.ResolvedAt != nil {
		resolved = *v.ResolvedAt
	}
	return map[string]any{
		"state": v.State, "triggeredAt": triggered, "resolvedAt": resolved, "milestoneAutoRetries": v.MilestoneAutoRetries,
		"shouldShow": show, "triggerReason": reason, "totalAutoRetries": total, "thresholds": map[string]int{"minAutoRetries": starThreshold},
	}
}

func EvaluateStar(dir string, s Settings, mark bool) map[string]any {
	eligible := func(s Settings) bool {
		return s.StarPrompt.State == "pending" && s.Stats.TotalAutoRetries >= starThreshold && s.StarPrompt.TriggeredAt == nil
	}
	if mark && eligible(s) {
		fresh, err := transact(dir, func(current *Settings, _ map[string]any) (bool, error) {
			if !eligible(*current) {
				return false, nil
			}
			now := timestamp()
			current.StarPrompt.TriggeredAt = &now
			current.StarPrompt.ResolvedAt = nil
			current.StarPrompt.MilestoneAutoRetries = max(current.StarPrompt.MilestoneAutoRetries, current.Stats.TotalAutoRetries)
			return true, nil
		})
		if err == nil {
			s = fresh
		}
	}
	return starPayload(s)
}

func SetStar(dir, next string) (map[string]any, error) {
	if next != "clicked" && next != "dismissed" && next != "copied_cli" {
		return nil, invalid("Invalid 'state' value: expected 'clicked', 'dismissed', or 'copied_cli'")
	}
	resolved := false
	s, err := transact(dir, func(s *Settings, _ map[string]any) (bool, error) {
		p := &s.StarPrompt
		resolved = p.State != "pending"
		if resolved {
			return false, nil
		}
		now := timestamp()
		p.State = next
		if p.TriggeredAt == nil {
			p.TriggeredAt = &now
		}
		p.ResolvedAt = &now
		p.MilestoneAutoRetries = max(p.MilestoneAutoRetries, s.Stats.TotalAutoRetries)
		return true, nil
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true, "starPrompt": starPayload(s), "alreadyResolved": resolved}, nil
}
