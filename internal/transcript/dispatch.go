package transcript

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/delegation"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	receiptLabel  = `(?i)\b(?:conversation[_ ]?id|subagent[_ ]?id|id)["']?\s*[:=]\s*["'\x60]?([A-Za-z0-9._:/-]{4,128})`
	flashCreation = `(?i)^(?:Created the following subagent:\s*)?\{\s*"conversation_?id"\s*:\s*"(` + uuid + `)"`
	flashDelivery = `(?i)^Message sent to "([^"]+)"\.?$`
	errorPrefix   = `(?i)^Encountered error in step execution:\s*`
)

type job struct {
	callID                                                                    string
	request                                                                   delegation.Request
	research                                                                  Object
	status                                                                    string
	ids                                                                       []string
	light                                                                     []int
	flashID                                                                   string
	concurrent, flash, wake, delivered, confirmed, replied, other, superseded bool
}

func (j *job) self() bool     { return j.wake || j.request.Has("self") }
func (j *job) launched() bool { return j.status != "failed" && (j.status == "launched" || j.replied) }

type dispatches struct {
	jobs, pending []*job
	keyed         map[string]*job
	reviews       []Object
	reviewers     map[string]Object
	lightIDs      []string
}

func (d *dispatches) flashID() string {
	found := ""
	for _, j := range d.jobs {
		if j.status == "failed" || j.superseded {
			continue
		}
		if !j.confirmed || j.flashID == "" || found != "" {
			return ""
		}
		found = j.flashID
	}
	return found
}
func (d *dispatches) flash(v Object) any {
	id := d.flashID()
	if id == "" || v["latestUserInputKey"] == "" {
		return nil
	}
	s := raw(v["latestUserInput"])
	if plan := raw(v["planRequest"]); plan != "" && (ApprovedLabel(s) != "" || v["latestInputFollowsPlan"] == true && Confirms(protocol.UserText(s))) {
		s = plan
	}
	return Object{"id": id, "request": protocol.UserText(s)}
}

func (d *dispatches) queue(c Object, concurrent bool, entry Entry, v Object) {
	j := &job{callID: protocol.Field(c, "id", "tool_call_id", "toolCallId"), concurrent: concurrent, status: "pending"}
	args := protocol.Maybe(c["args"])
	exec := false
	switch c["name"] {
	case "send_message":
		id := d.flashID()
		if id == "" && !slices.ContainsFunc(d.jobs, func(prior *job) bool { return !prior.superseded && prior.status != "failed" }) {
			id = protocol.Str(protocol.At(v, "previousFlash", "id"))
		}
		if id == "" || protocol.Role(protocol.Pick(args, "Recipient", "recipient")) != id {
			return
		}
		brief := protocol.Unquote(protocol.Pick(args, "Message", "message"))
		if !textutil.Match(`(?i)\bOWNS\b`, brief) || !textutil.Match(`(?i)\bDONE_WHEN\b`, brief) {
			return
		}
		for _, prior := range d.jobs {
			if prior.flashID == id {
				prior.superseded = true
			}
		}
		exec, j.wake, j.flashID, j.ids = true, true, id, []string{id}
	case "invoke_subagent":
		req := delegation.Parse(args)
		j.request = req
		for i, item := range req.Items {
			if item.Role != "" && item.Role != "research" {
				exec = true
			}
			if item.Light(protocol.Str(v["latestModel"]), protocol.Str(v["latestSettingsModel"])) {
				j.light = append(j.light, i)
			}
		}
		j.flash = req.Kind() == "flat" && req.Has("self") && protocol.Role(req.Items[0].Model) == "flash" && protocol.Role(protocol.Pick(args, "Workspace", "workspace")) == "inherit"
		if targets := req.Indices("research"); len(targets) > 0 {
			step := entry.Step
			idx := index(step["step_index"])
			j.research = Object{"stepKey": entry.Key(), "stepIdx": refIndex(idx), "createdAtMs": stamp(protocol.Pick(step, "created_at", "createdAt", "timestamp")), "toolCallId": j.callID, "kind": req.Kind(), "targetIndices": targets, "totalBatchItems": len(req.Items), "subagentIds": []string{}, "resolvedGeneric": false, "failed": false, "hookDenied": false, "replyStepKey": "", "replyStepIdx": nil, "replySubagentId": "", "verdict": nil}
			d.reviews = append(d.reviews, j.research)
			v["latestResearchInvokeKey"] = entry.Key()
			if idx >= 0 {
				v["latestResearchInvokeStep"] = idx
			}
		}
	default:
		return
	}
	if exec {
		d.jobs = append(d.jobs, j)
	}
	d.pending = append(d.pending, j)
	if j.callID != "" {
		if d.keyed == nil {
			d.keyed = map[string]*job{}
		}
		d.keyed[j.callID] = j
	}
}

func (j *job) matches(step Object, body, errText string, failed bool) bool {
	if name := protocol.First(step["tool_name"], step["toolName"], protocol.At(step, "metadata", "toolName")); name != "" {
		if j.wake {
			return name == "send_message"
		}
		return name == "invoke_subagent"
	}
	if j.wake {
		return textutil.Match(flashDelivery, body) || !j.concurrent && failed
	}
	if failed {
		return !j.concurrent || textutil.Match(`(?im)\binvoke_subagent\b|^subagent (?:launch|service|dispatch)\b`, errText+"\n"+body)
	}
	return textutil.Match(`(?i)^(?:created the following subagents?:|launched subagents?\b|subagents? (?:invoked|launched|created)\b)`, body) ||
		textutil.Match(`(?is)^(?:\{|\[).*?"(?:conversation_?id|subagent_?id|subagents)"\s*:`, body) ||
		(!j.concurrent && textutil.Match(`(?i)conversation[_ ]?id|subagent|research|invoked|launched`, body))
}
func receiptRole(item Object) string {
	return protocol.Role(protocol.Pick(item, "TypeName", "typeName", "type_name", "type"))
}

// A mismatched call ID is never evidence for a different call. With IDs
// absent, use an explicit role only if it identifies one outstanding request.
func (d *dispatches) matchJob(step Object, body, errText string, failed bool) *job {
	id := protocol.First(step["tool_call_id"], step["toolCallId"], protocol.At(step, "metadata", "toolCallId"))
	if j := d.keyed[id]; id != "" && j != nil {
		return j
	}
	var match *job
	role := ""
	if len(d.pending) > 1 || id != "" {
		role = receiptRole(parseReceipt(body).top)
	}
	for _, j := range d.pending {
		if id != "" && j.callID != "" || role != "" && !j.request.Has(role) || !j.matches(step, body, errText, failed) {
			continue
		}
		if match != nil {
			return nil
		}
		match = j
	}
	return match
}
func (d *dispatches) receipt(step Object, body, errText string) {
	if step["status"] == "RUNNING" || len(d.keyed)+len(d.pending) == 0 {
		return
	}
	failed := step["status"] == "ERROR" || errText != "" || textutil.Match(errorPrefix, body)
	j := d.matchJob(step, body, errText, failed)
	if j == nil {
		return
	}
	delete(d.keyed, j.callID)
	if i := slices.Index(d.pending, j); i >= 0 {
		d.pending = slices.Delete(d.pending, i, i+1)
	}
	if j.wake {
		d.wakeReceipt(j, body, failed)
		return
	}
	r := parseReceipt(body)
	// A batch may launch a reviewer while rejecting an executor, or
	// vice versa. Apply both outcomes before publishing worker IDs.
	if j.research != nil {
		d.researchReceipt(j, r, errText, failed)
	}
	if failed || rejected(r.top) || r.list != nil && !j.acceptBatch(r) {
		j.status = "failed"
		return
	}
	j.status = "launched"
	if j.self() {
		d.recordWorkers(j, r)
	}
}

func (d *dispatches) wakeReceipt(j *job, body string, failed bool) {
	m := textutil.RE(flashDelivery).FindStringSubmatch(body)
	j.delivered = !failed && m != nil && strings.EqualFold(m[1], j.flashID)
	if !j.delivered {
		j.status = "failed"
		for i := len(d.jobs) - 1; i >= 0; i-- {
			prior := d.jobs[i]
			if prior != j && prior.flashID == j.flashID && prior.confirmed {
				prior.superseded = false
				break
			}
		}
	}
}

func (d *dispatches) researchReceipt(j *job, r receipt, errText string, failed bool) {
	record := j.research
	record["resolvedGeneric"] = true
	switch {
	case failed && (textutil.Match(HookDenial, errText) || textutil.Match(HookDenial, r.body)):
		record["hookDenied"] = true
	case failed || r.rejected(j, "research"):
		record["failed"] = true
	default:
		ids := r.ids(j, "research")
		record["subagentIds"] = ids
		if d.reviewers == nil {
			d.reviewers = map[string]Object{}
		}
		for _, id := range ids {
			d.reviewers[strings.ToLower(id)] = record
		}
	}
}

// Return whether a self executor launched. Track other accepted roles
// independently, including when the self call in the same batch failed.
func (j *job) acceptBatch(r receipt) bool {
	accepted := false
	for i, v := range r.list {
		item := protocol.Obj(v)
		if item == nil || rejected(item) {
			continue
		}
		role := receiptRole(item)
		if role == "" && i < len(j.request.Items) {
			role = j.request.Items[i].Role
		}
		if role == "self" && j.self() {
			accepted = true
		} else if role != "" && role != "research" && j.request.Has(role) {
			j.other = true
		}
	}
	return accepted
}

func (d *dispatches) recordWorkers(j *job, r receipt) {
	j.ids = r.ids(j, "self")
	for i, id := range j.ids {
		j.ids[i] = strings.ToLower(id)
	}
	if j.flash && len(j.ids) == 1 {
		if m := textutil.RE(flashCreation).FindStringSubmatch(r.body); m != nil && strings.EqualFold(m[1], j.ids[0]) {
			j.flashID = j.ids[0]
		}
	}
	if len(j.light) > 0 {
		light := j.ids
		if j.request.Kind() == "batch" && len(j.light) < len(j.request.Indices("self")) {
			light = nil
			for _, i := range j.light {
				if i >= len(r.list) {
					continue
				}
				if item := protocol.Obj(r.list[i]); j.target(item, i, "self") && !rejected(item) {
					light = addID(light, strings.ToLower(receiptID(item)))
				}
			}
		}
		for _, id := range light {
			d.lightIDs = addID(d.lightIDs, id)
		}
	}
}

type receipt struct {
	body string
	top  Object
	list []any
}

func parseReceipt(s string) receipt {
	r := receipt{body: s}
	if i := strings.IndexAny(s, "[{"); i >= 0 {
		var v any
		if json.NewDecoder(strings.NewReader(s[i:])).Decode(&v) == nil {
			r.top, r.list = protocol.Obj(v), protocol.List(v)
			if r.top != nil {
				r.list = protocol.List(protocol.Pick(r.top, "subagents", "results", "agents"))
			}
		}
	}
	return r
}
func rejected(d Object) bool {
	return d["error"] != nil && d["error"] != false && d["error"] != "" || d["success"] == false || d["status"] == "ERROR"
}
func receiptID(d Object) string {
	return strings.TrimRight(strings.TrimLeft(protocol.Field(d, "conversationId", "conversation_id", "subagentId", "id"), "\"'\x60(<["), "\"'\x60>)],.;:")
}
func addID(ids []string, id string) []string {
	if n := textutil.Len(id); n >= 4 && n <= 128 && !textutil.Match(`\s`, id) && !slices.Contains(ids, id) {
		return append(ids, id)
	}
	return ids
}
func (j *job) target(item Object, i int, role string) bool {
	if item == nil {
		return false
	}
	if r := receiptRole(item); r != "" {
		return r == role
	}
	return i < len(j.request.Items) && j.request.Items[i].Role == role
}
func (r receipt) rejected(j *job, role string) bool {
	if rejected(r.top) {
		return true
	}
	found := false
	for i, v := range r.list {
		if d := protocol.Obj(v); j.target(d, i, role) {
			found = true
			if !rejected(d) {
				return false
			}
		}
	}
	return found
}
func (r receipt) ids(j *job, role string) []string {
	ids := []string{}
	if r.list != nil {
		for i, v := range r.list {
			d := protocol.Obj(v)
			if j.target(d, i, role) && !rejected(d) {
				ids = addID(ids, receiptID(d))
			}
		}
		return ids
	}
	label := textutil.RE(receiptLabel)
	if j.request.Kind() == "flat" {
		if r.top != nil {
			if rejected(r.top) || !j.target(r.top, 0, role) {
				return ids
			}
			if ids = addID(ids, receiptID(r.top)); len(ids) > 0 {
				return ids
			}
		}
		if m := label.FindStringSubmatch(r.body); m != nil {
			return addID(ids, m[1])
		}
		return addID(ids, textutil.RE(`(?i)\b`+uuid+`\b`).FindString(r.body))
	}
	for line := range strings.SplitSeq(r.body, "\n") {
		if textutil.Match(`(?i)\b`+role+`\b`, line) {
			if m := label.FindStringSubmatch(line); m != nil {
				ids = addID(ids, m[1])
			}
		}
	}
	if len(ids) > 0 {
		return ids
	}
	var all []string
	for _, m := range label.FindAllStringSubmatch(r.body, -1) {
		all = addID(all, m[1])
	}
	if len(all) == len(j.request.Items) {
		for _, i := range j.request.Indices(role) {
			ids = append(ids, all[i])
		}
	}
	return ids
}

func (d *dispatches) reply(sender, body string, entry Entry, v Object) {
	idx := index(entry.Step["step_index"])
	if r := d.reviewers[sender]; r != nil && (idx < 0 || index(r["stepIdx"]) < idx) {
		result := delegation.Verdict(Message(body))
		r["replyStepKey"], r["replyStepIdx"], r["replySubagentId"], r["verdict"] = entry.Key(), refIndex(idx), sender, result
		v["latestResearchReply"] = Object{"dispatchStepKey": r["stepKey"], "dispatchStepIdx": r["stepIdx"], "subagentId": sender, "replyStepKey": entry.Key(), "replyStepIdx": refIndex(idx), "verdict": result}
		return
	}
	var candidate *job
	count := 0
	for _, j := range d.jobs {
		if !j.self() || j.status == "failed" || j.superseded {
			continue
		}
		count++
		if slices.Contains(j.ids, sender) {
			candidate = j
			break
		}
		if len(j.ids) == 0 {
			candidate = j
		}
	}
	if candidate == nil || candidate.wake && !candidate.delivered {
		return
	}
	if len(candidate.ids) == 0 && (count != 1 || textutil.Match(`(?i)\bresearch\b`, sender) || (len(d.jobs) != 1 || len(d.reviews) != 0) && !textutil.Match(`(?i)\bself\b`, sender)) {
		return
	}
	candidate.replied = true
	if sender == candidate.flashID {
		candidate.confirmed = true
	}
}
func (d *dispatches) publish(v Object) {
	v["currentFlash"] = d.flash(v)
	v["invokedNonResearchSubagentSinceUserInput"] = len(d.jobs) > 0
	v["researchInvokeCountSinceUserInput"] = len(d.reviews)
	if d.reviews != nil {
		v["researchDispatchesSinceUserInput"] = d.reviews
	}
	if d.lightIDs != nil {
		v["launchedLightExecutorIds"] = d.lightIDs
	}
	status := "none"
	for _, j := range d.jobs {
		if j.launched() || j.other {
			v["hasLaunchedExecutor"] = true
		}
		if !j.self() || j.superseded || j.wake && !j.replied && j.status != "failed" {
			continue
		}
		if j.launched() {
			status = "launched"
			if j.replied {
				v["hasSubagentReplySinceUserInput"] = true
			}
		} else if j.status == "pending" && status != "launched" {
			status = "pending"
		} else if status == "none" {
			status = "failed"
		}
	}
	v["selfDispatchStatus"], v["invokedSelfSubagentSinceUserInput"] = status, status != "none"
}
