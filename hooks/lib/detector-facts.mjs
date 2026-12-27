/**
 * Layer 1 (Facts): Extract structured host facts, intent signals, tool outcomes,
 * and Swarm/Plan-Mode state indicators from raw hook payloads and transcripts.
 */
import crypto from "node:crypto";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  classifyModelTier,
  isSameModelIdentity,
  resolveSameLowTarget,
  CMD_TOOL_NAMES,
  EDIT_TOOL_NAMES,
  extractActiveSlashCommands,
  hasMeaningfulArtifactMeta,
  isBrainArtifactPlanPath,
  isTrackableToolPayload,
  nonEmptyString,
  normalizeBareTool,
  parseMaybeJson,
  sanitizeSnippet,
  shortFileLabel,
  unwrapUserRequestText
} from "./common.mjs";
import { isPlanApprovalNotice, stripTranscriptStepHeaders } from "./transcript.mjs";
import {
  hasTrailingBenignSearchPipe,
  hasVerifyCommand,
  isReadOnlyInspectCommand,
  stripLeadingCdAndRedirect
} from "./command-intent.mjs";
import {
  analyzeEditIntegrity,
  detectFakeGreenTestCommand,
  detectStubPlaceholdersDetails,
  filterStubsByAppliedFiles,
  isFilteredTestSubsetCommand
} from "./integrity-guard.mjs";
import {
  allowsTestWeakening,
  applyEditReceipt,
  classifyPlanReply,
  confirmsPlanReply,
  createFsProbeCache,
  deliveryGateToolEvidence,
  detectTestAssertionWeakeningDetails,
  extractVerifyScopes,
  filterTestWeakeningByAppliedFiles,
  isPlanRevisionFeedback,
  matchAppliedFileEntries,
  matchesCustomCheckCommand,
  normalizeRunChecksLabel,
  planPreferences,
  planToolEvidence,
  requestedProjectCheck,
  resolveCommandPackageDir,
  skipsPrePlanReview
} from "./plan-verification.mjs";

const WRITE_ONLY_TOOLS = new Set(["write_file", "write_to_file"]);

// Match the whole reply so a question, rejection, or request to revise the plan stays with the main agent.
function confirmsPlan(reply) {
  return confirmsPlanReply(reply);
}

function resolvePendingPlanApprovalState(inputEnvelope, transcriptTail, eventBlock, turnStartedAt, enabled) {
  const request = unwrapUserRequestText(inputEnvelope);
  const transcriptInput = nonEmptyString(transcriptTail?.latestUserInput);
  const matchesTranscript = inputEnvelope === transcriptInput || inputEnvelope === unwrapUserRequestText(transcriptInput);
  const rawApprovedNotice =
    isPlanApprovalNotice(inputEnvelope) || (matchesTranscript && isPlanApprovalNotice(transcriptInput));
  const planAdapterUnknown = transcriptTail?.adapter?.states?.planApproval === "unknown";
  const followsPlan = Boolean(
    !planAdapterUnknown && transcriptTail?.latestInputFollowsPlan && (!transcriptInput || matchesTranscript)
  );
  // When BeforeAgent fires before the host flushes the user's reply into transcript.jsonl,
  // transcriptTail still shows the prior turn ending in a pending plan (awaitingPlanReply).
  // Treat that unflushed reply as following the plan for revision detection only (chatApproval
  // still requires flushed followsPlan so approval heuristics never relax).
  const unflushedReplyAfterPlan = Boolean(
    !planAdapterUnknown && transcriptTail?.awaitingPlanReply && Boolean(inputEnvelope) && !matchesTranscript
  );
  const revisionFollowsPlan = Boolean(followsPlan || unflushedReplyAfterPlan || rawApprovedNotice);
  const primaryReply = classifyPlanReply(inputEnvelope, {
    followsPlan,
    hasApprovedNotice: rawApprovedNotice
  });
  const unflushedRevision = Boolean(
    unflushedReplyAfterPlan && isPlanRevisionFeedback(inputEnvelope, { followsPlan: true })
  );
  const transcriptRevision = Boolean(
    matchesTranscript &&
      transcriptInput &&
      transcriptInput !== inputEnvelope &&
      isPlanRevisionFeedback(transcriptInput, { followsPlan: revisionFollowsPlan })
  );
  const isRevisionRequested = Boolean(
    primaryReply.decision === "revision_requested" || unflushedRevision || transcriptRevision
  );
  const confirmed = !isRevisionRequested && confirmsPlan(request);
  const approvedNotice = Boolean(rawApprovedNotice && !isRevisionRequested && (!request || confirmed));
  const chatApproval = Boolean(!isRevisionRequested && followsPlan && confirmed);
  const recentEvent = eventBlock && eventBlock.ts >= turnStartedAt - 5000 ? eventBlock : null;
  const txDenial = transcriptTail?.latestPlanModeDenial;
  const block = enabled ? txDenial || recentEvent : null;
  // The tail scanner clears its denial at each USER_INPUT, even when the host omits indexes.
  const inputStep = /^step:(\d+)$/.exec(transcriptTail?.latestUserInputKey || "");
  const laterTxDenial = txDenial && (!inputStep || txDenial.stepIdx == null || txDenial.stepIdx > Number(inputStep[1]));
  const laterEvent = recentEvent && inputStep && recentEvent.stepIdx != null && recentEvent.stepIdx > Number(inputStep[1]);
  const laterDenial = matchesTranscript && (laterTxDenial || laterEvent);
  const isApproved = Boolean(!isRevisionRequested && (approvedNotice || chatApproval) && !laterDenial);
  const planDecision = isRevisionRequested ? "revision_requested" : isApproved ? "approved" : "none";
  return {
    approvedNotice,
    isApproved,
    isRevisionRequested,
    planDecision,
    activePlanBlock: block,
    requiresConfirmation: Boolean(block && !isApproved)
  };
}

const NON_FAILURE_EXIT1_CMD_RE =
  /^\s*(?:rg|ripgrep|grep|egrep|fgrep|findstr|select-string|sls|git\s+diff\b[^\n]*--quiet|git\s+grep\b|diff\b|fc\b|test\b|\[)\b/i;

const SHELL_CHAIN_RE = /(?:&&|\|\||[;|`])/;

const COMPILE_FAILURE_RE =
  /(?:\berror\s+TS\d{3,5}\s*:|^error\[E\d{4}\]:|\b(?:SyntaxError|ParseError|CompilationError|CompileError|IndentationError)\s*:|\b(?:Build failed with \d+ error|Failed to compile|Cannot find name\b|tsc\s+failed)\b|^\S+\.go:\d+:\d+:\s+(?:undefined:|cannot use|syntax error|imported and not used))/im;
const RUNTIME_FAILURE_RE =
  /(?:\b(?:AssertionError|AssertionFailed|Assertion failed)\b|FAIL:\s*Verification failed|\bnot ok\s+\d+\b|^\s*✖\s+|^\s*FAILED\s+\S+::|^\s*---\s*FAIL:\s+Test|\btest result:\s+FAILED\.)/im;
const MISSING_TARGET_INVOCATION_RE =
  /(?:^Could not find\s+['"][^'"\r\n]+['"]\s*$|npm\s+(?:ERR!|error)\s+code\s+ENOENT\b[\s\S]{0,240}package\.json|ENOENT:\s*no such file or directory,\s*open\s+['"][^'"]*package\.json['"]|No\s+package\.json\s+found\b|^ERROR:\s*file or directory not found:\s+\S+|error:\s*could not find\s+[`']Cargo\.toml[`']|go:\s*go\.mod\s+file\s+not\s+found\s+in\s+current\s+directory)/im;
const ANY_TEST_FAIL_SUMMARY_RE =
  /(?:^[ℹ#]\s*fail\s+[1-9]\d*\b|^\s*✖\s+failing\s+tests:|^\s*FAILED\s+\S+::|^\s*---\s*FAIL:\s+Test|\b[1-9]\d*\s+failed\b)/im;
const PURE_STATIC_CHECK_CMD_RE =
  /^(?:(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?\s+)?(?:tsc(?:\.cmd|\.exe)?(?:\s|$)|(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?typecheck(?:\s|$)|cargo(?:\.exe)?\s+check(?:\s|$)|go(?:\.exe)?\s+vet(?:\s|$))/i;

const PLAN_MODE_BLOCK_RE =
  /(?:plan\s*mode|only\s+read[- ]?only\s+tools|read[- ]?only\s+mode|cannot\s+write\s+in\s+plan|writes?\s+(?:are|is)\s+(?:disabled|blocked|not\s+allowed|forbidden)|tool\s+not\s+allowed\s+in\s+plan|计划模式|只读模式)/i;

const ARTIFACT_READONLY_RE = /(?:read[- ]?only|not\s+allowed|refused|blocked|denied|forbidden|不可写|只读)/i;

const EXPLICIT_ERROR_CONTINUATION_RE =
  /(?:还是(?:报错|出错|异常|崩溃|挂了|跑不通|测不过|通不过|有\s*bug|报同一个错)|依然(?:报错|出错|失败|异常|崩溃)|仍然(?:报错|出错|失败|异常)|又(?:报错|挂了|崩了)|同样的(?:错|报错|异常|失败)|\b(?:still\s+(?:failing|crashing|throwing|getting\s+(?:an?\s+)?error|seeing\s+(?:the\s+same\s+)?error)|same\s+(?:error|exception|bug|crash|failure)|error\s+still\s+(?:happens?|occurs?|persists?))\b)/i;

const SOFT_CONTINUATION_RE =
  /(?:还是不行|依然不行|仍然不行|没修好|还没解决|还是没解决|还是没好|\b(?:didn'?t\s+fix|still\s+broken|still\s+doesn'?t\s+work|not\s+fixed(?:\s+yet)?)\b)/i;

const DEBUG_INITIAL_RE =
  /(?:报错|出错|失败|排查|调试(?!面板|器|工具|栏|窗口|信息|日志|选项|按钮|模式)|修一下.*(?:错|bug|问题)|异常(?!处理|兜底|边界|路径|分支|场景|情况|恢复|安全|校验|测试|用例|单测|重试|防|拦截|告警|监控|检测|日志|记录|捕获|回退|降级|隔离|自动)|崩溃|死锁|竞态|卡死|跑不通|测不过|通不过|\b(?:error|exception|traceback|stack\s*trace|failing|failed|bug|crash|deadlock|race\s+condition|broken|debug|fix\s+(?:this|the)\s+(?:bug|error|issue|crash|failure))\b)/i;

const HARD_DEBUG_TASK_RE =
  /死锁|竞态|并发竞争|内存泄漏|(?:偶发|间歇性).{0,16}(?:失败|崩溃|超时)|(?:算法|性能).{0,8}瓶颈|\b(?:deadlocks?|(?:data|thread) races?|race conditions?|memory leaks?|(?:intermittent|flaky) (?:ci|tests?|crashes|failures?|timeouts?)|(?:algorithmic|performance) bottlenecks?)\b/i;

// Match a request to do the work, including a symptom followed by an imperative.
const DEBUG_ACTION_RE =
  /(?:^|[，。,:：.!！]\s*)(?:请帮我|帮我|请|先|只|仅|please\s+)?\s*(?:修复|修好|修一下|解决|排查|定位|诊断|优化|(?:fix|resolve|debug|investigate|diagnose|optimize)\b)/i;
const DEBUG_DISCUSSION_RE =
  /^(?:请问|(?:请|帮我)?(?:解释|介绍|举例|比较|翻译|总结)|什么是|如何|怎么(?:修复|排查)|(?:please\s+)?(?:what is|what are|explain|describe|translate|summarize|how (?:do|can|to))\b)|(?:是什么意思|最佳实践是什么)/i;
const SUBAGENT_PROHIBITION_PREFIX_ZH =
  "(?:不得|不能|不可|不用|不要|不使用|别|无需|禁止|严禁|不准|不许|切勿|关闭|不允许|勿)";
const SUBAGENT_PROHIBITION_VERB_ZH =
  "(?:调用|使用|启用|开启|启动|起|开|用|派|派遣|派发|派生|创建|拉起|调起|调|转给)";
const SUBAGENT_PROHIBITION_MOD_ZH = "(?:再|去|擅自|私自|自动|随意|允许|放行|恢复)?";

const DECLINES_DELEGATION_RE = new RegExp(
  `${SUBAGENT_PROHIBITION_PREFIX_ZH}\\s*${SUBAGENT_PROHIBITION_MOD_ZH}(?:委派|派工|(?:${SUBAGENT_PROHIBITION_VERB_ZH}\\s*)?(?:任何\\s*)?(?:\\/?boost|多智能体|子智能体|子代理|子模型|invoke_subagent|轻(?:量)?模型|轻执行))|(?:仅|只)(?:用|在)?主(?:线程|会话)|主(?:会话|线程)自己做|\\b(?:no|without|skip|disable|forbid|ban|never|do\\s+not|don['’]t)\\s+(?:(?:use|call|invoke|spawn|launch|create|dispatch|start|run)\\s+)?(?:any\\s+)?(?:\\/?boost|sub[- ]?agents?|invoke_subagent|delegation|delegate|light(?:weight)?\\s+models?)\\b`,
  "i"
);

// Keep the legacy executor veto independent of mandatory review.
const FORBIDS_SUBAGENTS_RE = new RegExp(
  `${SUBAGENT_PROHIBITION_PREFIX_ZH}\\s*${SUBAGENT_PROHIBITION_MOD_ZH}(?:委派|派工|(?:${SUBAGENT_PROHIBITION_VERB_ZH}\\s*)?(?:任何\\s*)?(?:多智能体|子智能体|子代理|子模型|invoke_subagent))|(?:仅|只)(?:用|在)?主(?:线程|会话)|主(?:会话|线程)自己做|\\b(?:no|without|skip|disable|forbid|ban|never|do\\s+not|don['’]t)\\s+(?:(?:use|call|invoke|spawn|launch|create|dispatch|start|run)\\s+)?(?:any\\s+)?(?:sub[- ]?agents?|invoke_subagent|delegation|delegate)\\b`,
  "i"
);

const ALLOWS_SUBAGENTS_RE =
  /(?<!不要|不得|不能|不可|不准|不许|禁止|严禁|切勿|不|别|勿|禁|没|未)(?:允许|恢复|放开|放行|解除(?:禁止|限制)?|可以|重新(?:允许|开启|启用|使用|调用)|开启|启用)\s*(?:再|继续)?(?:调用|使用|启用|派发|派生|起|派|用)?\s*(?:多智能体|子智能体|子代理|子模型|invoke_subagent)|(?<!不要|不得|不能|不可|不准|不许|禁止|严禁|切勿|不|别|勿|禁|没|未)取消\s*(?:禁止|禁用)\s*(?:调用|使用)?\s*(?:多智能体|子智能体|子代理|子模型|invoke_subagent)|\b(?<!not\s)(?<!don't\s)(?<!don’t\s)(?<!never\s)(?:allow|re-?enable|enable|resume|permit|unblock|lift\s+(?:the\s+)?ban\s+on)\s+(?:(?:using|calling|invoking|spawning)\s+)?(?:sub[- ]?agents?|invoke_subagent|delegation)\b/i;

const SUBAGENT_POLICY_META_CLAUSE_RE =
  /^(?:请问|为什么|为何|怎么|如何|什么是|啥是|(?:请|帮我)?(?:解释|介绍|讨论|说明|聊聊|讲讲)|(?:please\s+)?(?:why|how|what\s+(?:is|are|does)|explain|describe|discuss)\b)|(?:后(?:还是|仍然|依然)(?:会)?(?:执行|调用|触发|生效)|是什么意思|什么意思|怎么生效|如何生效|有什么用|的作用)[？?]*$/i;

const SUBAGENT_POLICY_QUOTED_EXAMPLE_RE =
  /(?:(?:比如|例如|譬如|像|假设|当)\s*(?:用户)?(?:说|输入|发|写|提到)?|(?:用户)?(?:说|输入|发|提到)|讨论|解释|测试|检查|验证)\s*[「『"“'`][^「『」』"“”'`]*(?:子智能体|子代理|子模型|多智能体|invoke_subagent|sub[- ]?agents?|delegation)[^「『」』"“”'`]*[」』"”'`]/i;

const EXPLICITLY_REQUESTS_LIGHT_SELF_RE =
  /(?:(?:用|使用|调用|派|派遣|派发|启动|开一个?|开启|启用|切到|交给|让|通过)\s*(?:一个?|个)?\s*(?:flash(?:_lite)?|same_low|轻(?:量)?模型|轻执行|本模型低思考|self\s*(?:子智能体|子代理|模型)|子智能体|子代理|invoke_subagent)|\b(?:use|call|invoke|spawn|dispatch|delegate\s+to)\s+(?:an?\s+)?(?:flash(?:_lite)?|same_low|light(?:weight)?|self)\s*(?:sub[- ]?agent|worker|model)?\b)/i;

const LEADING_SINGLE_TURN_AUTONOMY_RE = /^\s*\/(boost|swarm|run-workflow|teamwork)(?=$|\s)/i;
const AUTONOMY_USAGE_QUERY_TAIL_RE =
  /^(?:(?:命令|指令)\s*)?(?:有什么(?:用|作用|区别|效果|影响)|是什么(?:意思|作用|功能)?|什么意思|怎么(?:用|使用|开启|触发)|如何(?:用|使用|开启|触发)|干什么(?:的|用)?|用来干(?:嘛|什么)|介绍|解释|说明|用法|文档|和\s*\/?\w+|与\s*\/?\w+|vs\.?\s*\/?\w+|\b(?:what\s+(?:is|does)|how\s+(?:does|to)|explain|meaning|usage|help)\b)/i;
const AUTONOMY_QUESTION_WORD_RE =
  /(?:吗|呢|什么|怎么|如何|为何|为什么|是否|能否|可不可以|\b(?:what|why|how|does|can|is|are|should)\b)/i;

function resolveSubagentPolicyDelta(prose) {
  if (typeof prose !== "string" || !prose.trim()) return null;
  let delta = null;
  for (const rawClause of prose.split(/[。！？\n;；,，]+/)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (SUBAGENT_POLICY_META_CLAUSE_RE.test(clause) || SUBAGENT_POLICY_QUOTED_EXAMPLE_RE.test(clause)) {
      continue;
    }
    if (FORBIDS_SUBAGENTS_RE.test(clause)) {
      delta = "forbid";
    } else if (ALLOWS_SUBAGENTS_RE.test(clause)) {
      delta = "allow";
    }
  }
  return delta;
}

// A direct task request is narrower than lifting the session ban or choosing a model.
const REQUEST_AGENT = /^(?:(?:调用|使用|派遣?|派发|启动|开|用|让|交给|安排|创建|拉起|调起)\s*(?:([1-9一二两三四五六七八九多几])?(?:个|名))?|(?:please\s+)?(?:use|call|invoke|spawn|launch|start|create|delegate to)\s+(?:(an?|one|two|three|multiple|[1-9])\s+)?)\s*(?:(research|self|deepcoder|deepinvestigator|flash_lite|flash)\s*)?(?:子智能体|子代理|invoke_subagent\b|sub[- ]?agents?\b)/i;
const AGENT_COUNTS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  多: 0, 几: 0, multiple: 0, two: 2, three: 3 };
// Without a direct request marker, require a standalone command or an action.
const AGENT_TASK = /^(?:$|[:：.!]|吧$|去|来|帮|负责|做|并行|分别|独立|继续|处理|完成|执行|实现|排查|检查|查|看|找|分析|定位|调试|修|改|写|开发|审|复核|复查|测试|跑|验证|调查|研究|搜索|整理|总结|(?:to|for|on|with|and|now|please)\b)/;

export function explicitDelegation(text) {
  const slash = parseLeadingAuthorizedSlashCommand(text);
  if (slash) return { scope: slash };
  const prose = extractProseForIntent(text, { full: true })
    .replace(/「[^」\r\n]+」|『[^』\r\n]+』|“[^”\r\n]+”|‘[^’\r\n]+’|"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`/g, " ");
  for (const sentence of prose.split(/[。！\n;；]+/)) {
    if (/[?？]|吗\s*$|怎么|如何|用法|什么意思/.test(sentence) || SUBAGENT_POLICY_META_CLAUSE_RE.test(sentence.trim())) continue;
    for (const part of sentence.split(/[,，]+/)) {
      const grant = agentClause(part.trim().toLowerCase());
      if (grant) return grant;
    }
  }
  return null;
}

function agentClause(s) {
  const task = s.replace(/^(?:(?:这次|本次|本轮|现在|请你?|帮我|麻烦|直接|先|再|并行?|继续)\s*){0,4}/, "");
  const reuse = /^(?:(?:复用|联系|让)\s*(?:原来?的?|之前的|上次的|已有的?)(?:子代理|子智能体)|(?:please\s+)?(?:message|reuse) (?:the )?(?:previous |existing )?sub[- ]?agent\b)/.exec(task);
  const define = /^(?:定义(?:一个)?子(?:代理|智能体)|(?:please\s+)?define a sub[- ]?agent\b)/.exec(task);
  const match = reuse || define || REQUEST_AGENT.exec(task);
  const direct = /请|帮我|麻烦/.test(s.slice(0, s.length - task.length)) || task.startsWith("please ");
  if (!match || (!direct && !AGENT_TASK.test(task.slice(match[0].length).trim()))) return null;
  if (reuse || define) return { scope: reuse ? "send_message" : "define_subagent" };
  // A plural without a count permits one batch only.
  const count = match[1] || match[2];
  const limit = AGENT_COUNTS[count] ?? (Number(count) || (!count && match[0].endsWith("agents") ? 0 : 1));
  return { scope: match[3] || "agent", limit };
}

function parseLeadingAuthorizedSlashCommand(rawText) {
  const s = nonEmptyString(rawText);
  if (!s) return "";
  const match = LEADING_SINGLE_TURN_AUTONOMY_RE.exec(s);
  if (!match) return "";
  const cmd = match[1].toLowerCase();
  const tail = s.slice(match[0].length).trim();
  if (tail) {
    if (AUTONOMY_USAGE_QUERY_TAIL_RE.test(tail)) return "";
    if (/[?？]\s*$/.test(tail) && AUTONOMY_QUESTION_WORD_RE.test(tail)) return "";
  }
  const prose = extractProseForIntent(s, { full: true });
  if (resolveSubagentPolicyDelta(prose) === "forbid") return "";
  return cmd;
}
const DECLINES_MODEL_SWITCH_RE =
  /(?:禁止|不要|不得|不允许|别|勿|无需)\s*(?:切换|更换|换|切)\s*(?:模型|model)|(?:保持|沿用|跟随)\s*(?:当前|本(?:次)?|原(?:来)?)\s*(?:窗口)?模型|(?:子智能体|子代理|子模型)\s*(?:模型)?\s*(?:跟随|沿用)\s*当前窗口|(?:全程|一直|继续|严格|统一)?\s*锁定\s*(?:(?:当前|本(?:次)?|原(?:来)?)\s*(?:窗口)?\s*(?:模型|model)|[`"'‘“]?(?:Gemini(?:\s*\d(?:\.\d)?)?|Neon|Carbon|Helium|Hydrogen|Claude|Opus|Sonnet|GPT(?:-\d(?:\.\d)?)?|Orchestrator)\b)|(?:绝不|决不|不要|不得|严禁|禁止|不许|别|勿)\s*(?:使用|用|切到?|换到?|降级(?:到|成|为)?)\s*(?:低等|低配|更低|较弱|弱|便宜|轻量?)\s*(?:模型|model)|(?:严禁|禁止|不要|不得|不允许|别|勿)\s*(?:模型|model)\s*降级|\b(?:inherit\s+(?:the\s+)?current\s+model|do\s+not\s+(?:switch|downgrade)\s+models?|no\s+model\s+(?:switch|downgrade)|lock(?:ed)?\s+(?:to|on)\s+(?:this|the\s+current)\s+model)\b/i;

const UNATTENDED_GOAL_NON_ZH_KEYWORD_RE =
  /(?:一直修|修到全绿|跑到全绿|直到(?:全部|所有)?(?:测试|编译|构建|检查)?(?:全部)?通过|修通(?:全部|所有)|中途别停|别停下来|死磕到底|自动修到|全绿为止|全部修好为止|\b(?:fix\s+(?:all|every(?:thing)?|until)\s+(?:tests?\s+)?(?:pass|green)|keep\s+(?:fixing|going|trying)\s+until\s+(?:all\s+)?(?:tests?|build|ci)\s+(?:pass|green|succeed)|don'?t\s+stop\s+until\s+(?:all\s+)?(?:tests?|build)\s+(?:pass|green)|unattended\s+(?:fix|loop|run))\b)/i;
const UNATTENDED_GOAL_RE = new RegExp(`(?:无人值守|${UNATTENDED_GOAL_NON_ZH_KEYWORD_RE.source})`, "i");
const UNATTENDED_NEGATED_RE =
  /(?:不要|别|勿|无需|不用|禁止|不得|关闭|取消|退出|不(?:开启|启用|使用))\s*(?:开启|启用|进入|使用|用|走|跑|启动|运行)?\s*无人值守/;
const UNATTENDED_PASSIVE_CONSTRAINT_RE =
  /无人值守(?:模式|状态)?\s*(?:运行时|期间|下)[^\n。！？;；]{0,60}(?:仅记录|等待人工|严禁|禁止|不得|不要|勿|只读|跳过写操作)/;
const UNATTENDED_POSITIVE_ZH_RE =
  /(?:(?:开启|启用|进入|启动|使用|用|走|按)\s*无人值守(?:模式|执行|测试|修复|跑|运行)?|无人值守\s*(?:执行|测试|修复|修|跑|运行|推进|完成|开发|重构|排查|模式(?:下)?\s*(?:执行|测试|修复|修|跑|运行|推进|完成|开发|重构|排查)))/;

const TECH_INLINE_CODE_RE = /`([^`\r\n]{1,120})`/g;
const PURE_ASCII_TECH_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_./:@-]*$/;
const TECH_INLINE_MARKERS_RE = /(?:[\\/._]|--|\(\))/;
const CODE_EDIT_VERB_RE =
  /(?:修复|修好|修掉|修一下|修通|修改|改动|改一下|改好|改正|改掉|解决|重构|实现|编写|重写|优化|迁移|升级|改造|替换|删除|移除|清理|新增|添加|增加|集成|接入|补齐|补全|补上|加上|跑通|\b(?:fix|resolve|repair|patch|implement|build|create|add|integrate|refactor|rewrite|migrate|upgrade|update|modify|edit|change|remove|delete|extract|wire\s+up|hook\s+up)\b)/i;
const ENGINEERING_OBJECT_RE =
  /(?:bug|报错|出错|异常|失败|测试|单测|用例|断言|编译|构建|源码|代码|脚本|函数|方法|接口|api|组件|模块|配置|路由|钩子|插件|文件|目录|仓库|依赖|样式|页面|数据库|schema|校验逻辑|逻辑|\b(?:function|method|class|file|test|build|bug|error|issue|endpoint|route|config|hook|plugin|script|component|module|logic)\b)/i;
const COPY_EDIT_MODIFIER_RE =
  /(?:这段话|口播稿|文稿|文案|逐字稿|台词|正文|润色|语病|错别字)/;

function sanitizeProseForDebugIntent(prose) {
  return String(prose || "").replace(/《[^》]{1,40}》/g, " ");
}

function requestsUnattendedGoal(prose) {
  if (typeof prose !== "string" || !prose.trim()) return false;
  for (const rawSentence of prose.split(/[。！？\n;；]/)) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (UNATTENDED_GOAL_NON_ZH_KEYWORD_RE.test(sentence)) return true;
    if (!sentence.includes("无人值守")) continue;
    if (UNATTENDED_NEGATED_RE.test(sentence)) continue;
    if (UNATTENDED_PASSIVE_CONSTRAINT_RE.test(sentence)) continue;
    if (UNATTENDED_POSITIVE_ZH_RE.test(sentence)) return true;
  }
  return false;
}

function hasCodeEditTaskSignal(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return false;
  if (distinctFileRefs(rawText).size > 0) return true;
  const withoutFenced = rawText.replace(/```[\s\S]*?```/g, " ");
  TECH_INLINE_CODE_RE.lastIndex = 0;
  let m;
  while ((m = TECH_INLINE_CODE_RE.exec(withoutFenced)) !== null) {
    const inner = m[1].trim();
    if (!inner || /[^\x00-\x7f]/.test(inner)) continue;
    if (TECH_INLINE_MARKERS_RE.test(inner) || PURE_ASCII_TECH_IDENT_RE.test(inner)) {
      return true;
    }
  }
  const withoutCode = withoutFenced.replace(/`[^`\r\n]+`/g, " ");
  for (const rawClause of withoutCode.split(/[，,。！？\n;；]/)) {
    const clause = rawClause.trim();
    if (!clause || COPY_EDIT_MODIFIER_RE.test(clause)) continue;
    if (CODE_EDIT_VERB_RE.test(clause) && ENGINEERING_OBJECT_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

const NEGATED_EDIT_INTENT_RE =
  /(?:(?:先)?(?:别|不要|不用|不必|勿|禁止)(?:修改|改动|改代码|动代码|写代码|改(?!动|代码)|动(?!代码)|写(?!代码)|修(?!改))(?!\s*(?:别的|其他|其它|无关|其余))|只(?:看|查|分析|解释|排查|定位|跑|运行|看看)|仅(?:分析|排查|查看|解释|定位)|\b(?:do\s+not|don'?t)\s+(?:edit|modify|change|fix)(?!\s+(?:other|unrelated|any\s+other))|\bonly\s+(?:analyze|explain|check|inspect|diagnose|run)\b)/i;

// Recognize complete, bounded targets only. An unknown target or a mixed list
// such as "配置和代码" must retain the original no-edit veto.
const SCOPED_EDIT_TARGET_RE =
  /^(?:(?:插件|客户端|模型|系统|项目|数据库)?(?:配置(?:文件)?|设置)|插件|环境变量|数据库结构|(?:外部|公共|公开)?接口|测试(?:文件|用例)?|(?:the\s+)?(?:plugin|(?:plugin\s+|client\s+|model\s+)?(?:settings|config(?:uration)?)|environment variables?|database schema|public api|tests?))$/i;
const SCOPED_EDIT_PATH_RE =
  /^(?:(?:[\w.-]+[\\/])+[\w.-]*|[\w-]+\.[a-z0-9.]+|[\w./\\-]+\s*(?:目录)?(?:以外|之外)的文件)$/i;

const DEFERRED_EDIT_INTENT_RE =
  /(?:(?:改动|修改|编辑|写)(?:代码|文件)?之?前(?:请)?(?:先|务必先)?[^\n。；！？.;!?]{0,24}(?:复述|确认|对齐|告知|说明|汇报|出方案|给方案|提方案|讨论|沟通|审批|批准)|先[^\n。；！？.;!?]{0,24}(?:复述(?:计划|方案)|确认(?:范围|方案|计划)|对齐(?:范围|方案|需求)|出(?:方案|计划)|等(?:我|用户)(?:确认|批准|同意|点头))[^\n。；！？.;!?]{0,16}(?:再|后)(?:改|修|写|动|执行|实施)|(?:确认|批准|同意|点头|对齐)(?:范围|方案|计划)?之?后(?:再|才)(?:改|修改|改动|写|动)(?:代码|文件)?|\b(?:before\s+(?:editing|modifying|changing|writing)(?:\s+(?:any\s+)?(?:code|files?))?[^\n.!?;]{0,40}\b(?:confirm|restate|align|review|ask|approve|plan)\b|(?:confirm|restate|align|review|approve)\b[^\n.!?;]{0,40}\bbefore\s+(?:editing|modifying|changing|writing)\b))/i;

const DIAGNOSTIC_OR_CHECK_INQUIRY_RE =
  /(?:为什么|为何|怎么回事|什么原因|啥原因|什么问题|哪里(?:有|出了)?(?:问题|错|bug)|哪儿(?:有|出了)?(?:问题|错|bug)|问题出在哪|错在哪|怎么会|什么意思|(?:帮我|先|只)?(?:分析|解释|诊断|评估|定位|查一下|看看)(?:一下)?|(?:跑|运行|执行|测)一下|\b(?:why\s+(?:is|does|did|are|do)|what(?:'s|\s+is)\s+(?:wrong|causing|the\s+(?:cause|error|issue|reason))|how\s+come|explain|analyze|diagnose|investigate)\b)/i;

const IMPERATIVE_FIX_INTENT_RE =
  /(?:(?:帮我|请|顺便|直接|一起|并|再|去|试着|继续)\s*(?:修(?:复|好|掉|一下|通)?|改(?:好|掉|一下|正)?|解决|修改)|(?!\s*(?:之后|以后|后|前|之前))(?:修(?:复|好|掉|一下|通)|改(?:好|掉|一下|正)|解决(?:一下|掉)|跑通)(?!\s*(?:之后|以后|后|前|之前|了没|了吗))|把[^\n，。；！？,.;!?]{1,24}(?:修(?:复|好|掉|一下|通)|改(?:好|掉|一下|正)|跑通|解决)|\b(?:please\s+|help\s+(?:me\s+)?|and\s+|then\s+)?(?:fix|resolve|repair|patch)\s+(?:it|this|the|all|failing|broken|test|tests|build|bug|error|issue))/i;

const DIRECT_TASK_MUTATE_RE =
  /(?:^(?:修|改|修复|修改|解决|重构|实现|新增|加上?|补上?)|(?:修复|修好|修一下|修掉|改一下|改好|解决掉?|重构|实现|新增|加上|补上|跑通)|\b(?:fix|resolve|repair|refactor|implement)\b)/i;

const FEASIBILITY_QUESTION_RE =
  /(?:能不能|可不可以|能否|是否(?:可以|支持|能够)|有没有办法|行不行|支不支持|\b(?:can\s+(?:we|you|it)|could\s+(?:we|you)|is\s+it\s+possible|does\s+it\s+support)\b)/i;

const SUBSTANTIVE_EXEC_INTENT_RE =
  /(?:(?:帮我|请|直接|立即|马上|开始|顺手|一起)?\s*(?:修复|修好|修掉|修一下|修改|改动|改一下|改好|实现|开发|编写|重写|重构|优化|迁移|升级|改造|替换|删除|移除|清理|新增|添加|增加|集成|接入|补齐|补全|补上|加上|做成|跑通|解决)|\b(?:fix|resolve|repair|patch|implement|build|create|add|integrate|refactor|rewrite|migrate|upgrade|update|modify|edit|change|remove|delete|extract|wire\s+up|hook\s+up)\b)/i;

const GLOBAL_SETTINGS_ONLY_RE =
  /(?:把\s*(?:cmd|agy[-_]?cmd)?\s*(?:自动)?(?:重试|轻执行|门禁)(?:次数|模式|档位)?\s*(?:改成|设为|调成|调到|设置为)|修改\s*(?:自动)?(?:重试|轻执行|门禁)配置)/i;

const LIGHT_EXEC_CONTEXT_ISOLATION_TOKENS = 120000;
const LIGHT_EXEC_AUTO_XHIGH_CONTEXT_TOKENS = 60000;
const LIGHT_EXEC_AUTO_HIGH_CONTEXT_TOKENS = 100000;

const TRIVIAL_MICRO_EDIT_RE =
  /(?:(?:改|修|调整|换|加|删|去掉)\s*(?:一下|一个|个|掉)?\s*(?:typo|拼写(?:错误)?|错别字|文案|措辞|标点|空格|缩进|格式|配色|颜色|字号|字体|边距|样式|注释|一行(?:日志|代码)?|常量|超时(?:时间|值)?|端口|版本号|标题|标签)|把[^\n，。；！？,;!?]{0,32}(?:typo|拼写(?:错误)?|错别字|文案|措辞|标点|空格|缩进|格式|配色|颜色|字号|字体|边距|样式|注释|一行(?:日志|代码)?|常量|超时(?:时间|值)?|端口|版本号|标题|标签)[^\n，。；！？,;!?]{0,8}(?:改|修|调整|换|加|删|去掉|微调)|(?:错别字|拼写错误|标点|(?:提示)?文案|微调|小改|顺手改)(?:一下|一点)?|\b(?:fix\s+(?:a\s+)?typo|typo|rename\s+(?:a|this|the)\s+(?:var|variable|label|title|constant)|tweak\s+(?:the\s+)?(?:copy|text|color|font|padding|margin|spacing|label|style)|one[- ]line\s+(?:fix|change|edit)|quick\s+(?:tweak|fix)|small\s+(?:tweak|edit|fix)|minor\s+(?:tweak|edit|fix|change)|update\s+(?:the\s+)?(?:comment|version|constant|label|copy|color))\b)/i;

const SAME_CONSTANT_MULTI_FILE_RE = /(?:同一(?:个)?|相同(?:的)?|同样(?:的)?|的一个)\s*(?:常量|端口|版本号|超时值)/i;
const SHARED_CONTEXT_RE = /(?:必须|需要|要求|应当)?\s*(?:共享(?:同一)?|使用同一|保持同一)\s*(?:上下文|context|session|会话)/i;
const SERIAL_DEPENDENCY_RE = /(?:强依赖|必须串行|串行(?:执行|处理|完成)|严格按顺序|前后依赖|有依赖关系)/i;

const CONTEXT_COUPLED_FOLLOWUP_RE =
  /(?:(?:按|照|沿着|继续按)(?:刚才|刚刚|上面|前面|上次|之前)(?:说的|聊的|那套|那个)?|(?:把|将)(?:刚才|刚刚|上面|前面|那个|这个)(?:再|继续)?(?:改|调|优化|修|完善)|(?:再|继续)(?:改|调|优化|顺)(?:一下|一点|顺一点|顺些)|\b(?:as\s+discussed|like\s+we\s+talked\s+about|continue\s+(?:tweaking|adjusting|polishing)\s+(?:that|this|it)|polish\s+(?:that|this|it)\s+(?:a\s+bit|further))\b)/i;

// Scope, implementation and verification are separate evidence. A generic
// "all", a file list or a test keyword alone does not describe a handoff.
const MULTI_SCOPE_RE =
  /(?:(?:多个?|[2-9两三四五六七八九十]\s*个?)(?:文件|模块|组件|页面|接口|服务|目录|功能)|跨模块|跨文件|前后端|\b(?:multiple|[2-9])\s+(?:files|modules|components|endpoints)\b)/i;
const IMPLEMENTATION_RE =
  /(?:重构|重写|迁移|改造|实现|开发|集成|接入|(?:补齐|加上|新增).{0,20}(?:幂等|鉴权|重试|校验|缓存|接口|路由)|\b(?:refactor|rewrite|migrate|implement|integrate|build)\b)/i;
const TEST_WORK_RE =
  /(?:(?:补齐|补全|补充|补|加上|新增|编写|跑通|覆盖).{0,24}(?:单测|测试)|\b(?:with|and|add|write|run)\s+(?:(?:unit|integration)\s+)?tests?\b)/i;

const CODE_FILE_TOKEN_RE =
  /(?:^|[\s"'`(\[（，,、:：;；])((?:[A-Za-z]:[\\/])?(?:[\w.-]+[\\/])*[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|vue|svelte|html|css|scss|less|json|ya?ml|toml|sql|sh|ps1|md))(?=$|[\s"'`)\]），,、。:：;；!?！？])/gi;

const TEAMWORK_MIGRATION_RE =
  /(?:跨天(?:重构|迁移|开发)|仓库级(?:重构|迁移|重写)|全仓库(?:重写|迁移|重构)|整个项目(?:重写|迁移)|大规模框架迁移|\b(?:repo[- ]?wide\s+(?:migration|rewrite|refactor)|multi[- ]?day\s+(?:migration|rewrite|refactor)|full\s+codebase\s+(?:migration|rewrite))\b)/i;

const PRE_PLAN_CONFLICTING_SLASHES = new Set([
  "swarm",
  "teamwork",
  "boost",
  "run-workflow",
  "goal",
  "compact",
  "browser",
  "generative_ui",
  "btw"
]);

const EXPLICIT_PLAN_DRAFT_RE =
  /(?:(?:先|帮我|请)?(?:只读)?(?:调研|分析|排查)?[^\n。；！？.;!?]{0,16}(?:出|给|写|制定|起草|生成|整理)(?:一份|一个)?(?:详细|完整)?(?:的)?(?:实施|修改|变更|重构|改造|技术)?(?:计划|方案)|(?:实施计划|修改方案|变更方案)(?:等我|待我|先给我)|(?:write|draft|create|propose|produce)\s+(?:an?\s+)?(?:detailed\s+)?(?:implementation\s+)?plan\b)/i;

const PRE_PLAN_HIGH_RISK_OR_MULTI_RE =
  /(?:(?:(?<![0-9.])(?:[3-9]|[1-9]\d+)|(?:十[一二三四五六七八九]?|[二三四五六七八九]十[一二三四五六七八九]?|[三四五六七八九]))\s*个?(?:以上)?(?:文件|模块|组件|页面|接口|服务|目录|钩子)|(?:多(?:个)?(?:模块|服务|目录)|跨模块|跨文件|前后端|端到端|全链路|架构(?:重构|调整|升级)|重构|重写|迁移|公共接口|公开\s*API|外部契约|数据(?:库)?(?:结构|表|schema|迁移)|鉴权|认证|权限|支付|安全(?:边界|审计|加固)|高风险|破坏性)|\b(?:(?:[3-9]|[1-9]\d+)\+?\s+(?:files?|modules?|components?|services?|endpoints?)|multiple\s+(?:modules?|services?)|across\s+(?:files?|modules?)|refactor(?:ing)?|rewrite|migrat(?:e|ion)|architectur(?:e|al)|public\s+api|breaking\s+change|database\s+schema|auth(?:entication|orization)?|payment|security|high[- ]risk)\b)/i;

const PLAN_COMMAND_USAGE_QUERY_RE =
  /(?:(?:介绍|解释|说明|讲讲|聊聊|对比|比较|查询|查一下|看看)(?:一下|下)?[^\n。；！？]{0,16}\/plan\b|\/plan\b[^\n。；！？]{0,16}(?:和|与|跟|vs\.?)[^\n。；！？]{0,16}\/[a-z][\w-]*[^\n。；！？]{0,16}(?:区别|对比|差异|不同|怎么选)|\/plan\b[^\n。；！？]{0,16}(?:是什么|是干嘛的|干什么用|有什么用|怎么用|如何用|啥意思|什么意思|的作用|的用法)|\b(?:what\s+(?:is|does)|how\s+does|explain|compare|describe)\s+[^\n.!?;]{0,24}\/plan\b)/i;

const PLAN_COMMAND_DECLINED_OR_TOGGLE_RE =
  /(?:(?:不要|不用|别|无需|不必|关闭|关掉|禁用|跳过)\s*(?:用|使用|开启|启用|触发|走)?\s*\/plan\b|把\s*\/plan\b[^\n。；！？]{0,16}(?:关掉|关闭|禁用|去掉|取消)|\b(?:don['’]t|do\s+not|no|without|skip|disable|turn\s+off)\s+(?:use\s+|using\s+)?\/plan\b)/i;

const PRE_PLAN_HANDOFF_HEAD_CHARS = 3000;
const PRE_PLAN_HANDOFF_TAIL_CHARS = 1500;

const POST_CODE_FINAL_REVIEW_CLAUSE_RE =
  /(?:终审|收尾|完工后|完成后|全部(?:绿灯|通过|测试通过)后|测试通过后|改完后|修改完成后|核销\s*diff|对照(?:上述|该)?计划书?(?:逐条)?核销|交付前|\bfinal\s+review\b|\bfinally\b|\bafter\s+(?:all\s+)?(?:tests?|checks?|edits?|changes?|implementation|green)\b|\bagainst\s+(?:the\s+)?diff\b|\bpost[- ]?(?:code|edit|implementation)\b|\bof\s+(?:the\s+)?diff\b)/i;

const EXPLICIT_PRE_PLAN_REVIEW_REQUEST_RE =
  /(?:(?:^|[，,、:：\s])(?:请|帮我|务必)?\s*(?:先|重新)\s*(?:冷审|盲审|预审|审查|审阅|复核)(?:一下|一遍)?(?:这[份个]?|该|上述|以下)?(?:交接简报(?:里|中)的)?(?:实施|执行|修改|变更)?(?:计划|方案)|(?:^|[，,、:：\s])(?:请|帮我|务必|先|重新)\s*(?:对|给)(?:这[份个]?|该|上述|以下)?(?:交接简报(?:里|中)的)?(?:实施|执行|修改|变更)?(?:计划|方案)\s*(?:先)?(?:做|跑|来|启动|进行|执行)(?:一次|一轮|1\s*轮)?(?:写(?:码)?前|事前)?(?:计划|方案)?(?:冷审|盲审|预审|审查|审阅|复核)|(?:^|[，,、:：\s])(?:请|帮我|务必)?\s*(?:先|写(?:码)?前|动手前|执行前|实施前|落地前|改代码前)\s*(?:请|帮我|务必)?\s*(?:先)?(?:做|跑|来|启动|进行|执行)(?:一次|一轮|1\s*轮)?(?:写(?:码)?前|事前)?(?:计划|方案)?(?:冷审|预审)|(?:写(?:码)?前|动手前|执行前|实施前|落地前|改代码前)\s*(?:请|帮我|务必)?\s*(?:先)?(?:冷审|盲审|预审|审查|审阅|复核)(?:一下|一遍)?(?:这[份个]?|该|上述|以下)?(?:实施|执行|修改|变更)?(?:计划|方案)|\b(?:(?:run|do|perform)\s+(?:a\s+)?(?:pre[- ]?(?:code|plan)\s+(?:cold\s+|plan\s+)?(?:review|audit)|(?:cold|plan)\s+(?:review|audit)\s+(?:first|before\s+(?:coding|editing|executing|implementing)))|(?:cold[- ]?review|pre[- ]?review)\s+(?:this|the)\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?|(?:audit|review)\s+(?:this|the)\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\s+(?:first|before\s+(?:coding|editing|executing|implementing)))\b)/i;

const REPLAN_OVERRIDE_RE =
  /(?:(?:不要|别|不用|不再|放弃|作废|推翻|废除|忽略)\s*(?:按|沿用|继续用|执行|采用)?(?:(?:旧(?:的)?|原(?:先|来|有)?(?:的)?|上面(?:的)?|这份|该|之前(?:的)?)(?:已(?:批准|获批|确认)的)?|已(?:批准|获批|确认)的)(?:实施|执行|修改|变更)?(?:计划|方案)(?!\s*(?:审批|提审|评审|冷审|审查|审阅|复核|里|中|的?第))|(?:旧(?:的)?|原(?:先|来|有)?(?:的)?|之前(?:的)?)(?:已(?:批准|获批|确认)的)?(?:实施|执行|修改|变更)?(?:计划|方案)(?:作废|废止|推翻|不要了|不用了)|(?:重新|另行|从头)\s*(?:帮我|请)?(?:起草|制定|设计|出|写|规划|生成)(?:一份|一个)?(?:新(?:的)?)?(?:实施|执行|修改|变更|重构)?(?:计划|方案)|\b(?:ignore|discard|replace|abandon|drop|scrap)\s+(?:the\s+)?(?:old|previous|prior|existing|approved)\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\b|\b(?:draft|write|create|make)\s+a\s+new\s+(?:implementation\s+|execution\s+)?plan\b)/i;

const PRE_APPROVED_PLAN_STATUS_RE =
  /(?:已(?:经)?(?:批准|获批|审批(?:通过)?|通过审批|确认|定稿|敲定|审定)(?:过)?的(?:这[份个]?|该|上述|以下|原)?(?:实施|执行|修改|变更|重构|改造|技术)?(?:计划|方案)|(?:实施|执行|修改|变更|重构|改造|技术)?(?:计划|方案)(?:已经|已)(?:获批|批准|审批(?:通过)?|通过审批|审定|定稿|敲定)|(?:无需|不用|不必|不要|(?<![回避防减])免(?:去|于)?)(?:(?:再|再次|重新|重复)?(?:提审|走\s*\/?plan\b|出(?:新)?(?:方案|计划)|重新调研)|(?:再|再次|重新|重复)审批|审批(?!流|状态|节点|规则|接口|权限|逻辑))|(?:已经|已)在(?:上[一个]?|前[一个]?|旧|原)(?:窗口|会话|轮)[^\n，,。；！？.;!?]{0,12}(?:批准|获批|确认|审定|审批|冷审)|\b(?:already|pre)[- ]?approved\s+(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\b|\b(?:the\s+|this\s+)?(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\s+(?:is|has\s+been|was)\s+(?:already\s+)?(?:approved|finalized|signed\s+off)\b|\b(?:no\s+need\s+to\s+re-?approve|skip\s+re-?approval|already\s+approved\s+in\s+(?:the\s+)?(?:previous|prior|other)\s+(?:window|session|chat))\b)/i;

const DIRECT_EXTERNAL_PLAN_EXEC_RE =
  /(?:(?:直接|立刻|马上|顺着|照着)(?:按(?:照)?|依(?:照)?)(?:上述|以下|下面|这[份个]?|该|此)?(?:实施|执行|修改|变更)?(?:计划|方案)(?:文件|书)?[^\r\n。；！？!?]{0,60}(?:落地|执行|实施|开工|开发|推进|修改|改造|改|做)|(?:按(?:照)?|依(?:照)?)(?:上述|以下|下面|这[份个]?|该|此)(?:实施|执行)(?:计划|方案)(?:文件|书)?(?:直接|分批|顺序|逐步|按步骤)?[^\r\n。；！？!?]{0,20}(?:落地|执行|实施|开工|推进|修改|改造|改)|(?:按(?:照)?|依(?:照)?)(?:上述|以下|下面|这[份个]?|该|此)(?:计划|方案)(?:文件|书)?(?:直接|分批|顺序|逐步|按步骤)[^\r\n。；！？!?]{0,20}(?:落地|执行|实施|开工|推进|修改|改造|改)|(?:这是|以下是|下面是)(?:上[一个]?窗口(?:生成|输出|给)?的|我(?:写好|整理好|定好|准备好)?的)?(?:实施|执行)计划[^\r\n。；！？!?]{0,24}(?:按(?:照)?(?:上述|该|此|这[份个]?)?计划|直接|分批|顺序)[^\r\n。；！？!?]{0,24}(?:落地|执行|实施|开工|推进|修改|改造|改)|(?:先)?(?:读取|读一下|看|打开)[^\r\n。；！？!?]{0,160}(?:implementation[_ -]?plan(?:[_ -][^\s`"'）)】]*)?\.md|(?:实施|执行)计划(?:文件|书)(?:[:：]?[ \t]*\r?\n[^\r\n]{0,180}implementation[_ -]?plan(?:[_ -][^\s`"'）)】]*)?\.md)?)(?:[^\r\n。；！？!?]{0,80}|[ \t]*(?:\r?\n[ \t]*){1,2})(?:直接|按(?:照)?(?:上述|该|此|这[份个]?)?(?:实施|执行)?计划|按步骤|分批|顺序)[^\r\n。；！？!?]{0,48}(?:落地|执行|实施|开工|推进|修改|改造|改)|\b(?:execute|implement|follow|carry\s+out)\s+(?:the\s+|this\s+)?(?:following\s+|attached\s+|above\s+)?(?:implementation[_ -]|execution[_ -])?plan(?:\.md)?\s+(?:directly|as\s+written|step\s+by\s+step)\b|\bread\s+[^\r\n!?;]{0,160}implementation[_ -]?plan(?:[_ -][^\s`"')]*)?\.md(?:[^\r\n!?;]{0,60}|[ \t]*(?:\r?\n[ \t]*){1,2})\b(?:implement|execute|apply|follow)\b)/i;

const HANDOFF_BRIEF_RE =
  /(?:(?:交接简报|上下文交接|跨窗(?:口)?交接|会话交接|换窗交接|新窗口交接|接手简报|交接摘要|交接文档|交接说明|交接提示词)(?!\s*(?:功能|模块|页面|组件|面板|接口|导出|导入|模板|字段|能力|服务|API))|(?:这是|以下是|下面是|附上|承接|接)(?:上[一个]?|前[一个]?|旧|原)(?:窗口|会话)(?:的)?(?:交接|进度|上下文|背景|简报|摘要|总结)|(?:新窗口(?:接手|承接|继续)|从上[一个]?窗口(?:转过来|切过来|接手|继续))|(?:帮我|请|先|给新窗口)?(?:出|给|写|生成|整理|总结|汇总)(?:一份|一个)?(?:给新窗口(?:用)?的?)?(?:上下文)?(?:交接|转移|换窗)(?:简报|摘要|总结|文档|说明|提示词|指令)(?!\s*(?:功能|模块|页面|组件|面板|接口|导出|导入|模板|字段|能力|服务|API))|\b(?:session\s+|context\s+|window\s+)?handoff\s+(?:brief|summary|notes?|context|prompt|doc(?:ument)?)(?!\s+(?:panel|page|view|screen|component|widget|feature|module|endpoint|api|service|export|import|template|field|button|modal|drawer|tab|ui)\b)\b|\b(?:continuing|handing\s+off|transferred)\s+from\s+(?:the\s+)?(?:previous|prior|last|old)\s+(?:window|session|chat|conversation)\b)/i;

const LEADING_SWARM_SLASH_RE = /^\s*\/swarm(?=$|\s)/i;
const LEADING_GOAL_SLASH_RE = /^\s*\/goal(?=$|\s)/i;
const LEADING_AUTONOMY_SLASH_RE = /^\s*\/(swarm|teamwork|boost|run-workflow)(?=$|\s)/i;

function isHostSwarmEndedPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  return (
    payload.swarmEnded === true ||
    payload.swarm_ended === true ||
    payload.swarmActive === false ||
    payload.swarm_active === false ||
    payload.metadata?.swarmEnded === true ||
    payload.metadata?.swarm_ended === true ||
    payload.metadata?.swarmActive === false ||
    payload.metadata?.swarm_active === false
  );
}

function parseStepKeyPosition(key) {
  if (typeof key !== "string" || !key) return null;
  const stepMatch = /^step:(\d+)$/.exec(key);
  if (stepMatch) return { kind: "step", value: Number(stepMatch[1]) };
  const byteMatch = /^byte:(\d+)$/.exec(key);
  if (byteMatch) return { kind: "byte", value: Number(byteMatch[1]) };
  const tsByteMatch = /^ts:.*@(\d+)$/.exec(key);
  if (tsByteMatch) return { kind: "byte", value: Number(tsByteMatch[1]) };
  return null;
}

function isSwarmActivitySuperseded(txKey, txStep, clearedKey, clearedStep) {
  if (txKey && clearedKey && txKey === clearedKey) return true;
  if (Number.isSafeInteger(txStep) && Number.isSafeInteger(clearedStep) && txStep <= clearedStep) {
    return true;
  }
  const txPos = parseStepKeyPosition(txKey);
  const clPos = parseStepKeyPosition(clearedKey);
  if (txPos && clPos && txPos.kind === clPos.kind && txPos.value <= clPos.value) {
    return true;
  }
  return false;
}

function hasFreshTranscriptSwarmActivity(transcriptTail, state) {
  if (!transcriptTail?.hasSwarmActivity) return false;
  const txKey = nonEmptyString(transcriptTail.latestSwarmActivityKey);
  const txStep = Number.isSafeInteger(transcriptTail.latestSwarmActivityStep)
    ? transcriptTail.latestSwarmActivityStep
    : null;
  if (!txKey && txStep === null) {
    return !(state?.swarmClearedAfterKey || Number.isSafeInteger(state?.swarmClearedAtStep));
  }
  return !isSwarmActivitySuperseded(
    txKey,
    txStep,
    nonEmptyString(state?.swarmClearedAfterKey),
    Number.isSafeInteger(state?.swarmClearedAtStep) ? state.swarmClearedAtStep : null
  );
}

function isTranscriptUserTurnAfterSwarmEnd(transcriptTail) {
  if (transcriptTail?.swarmLifecycle !== "ended") return false;
  const userPos = parseStepKeyPosition(nonEmptyString(transcriptTail.latestUserInputKey));
  const endPos = parseStepKeyPosition(nonEmptyString(transcriptTail.latestSwarmEndKey));
  if (userPos && endPos && userPos.kind === endPos.kind) {
    return userPos.value > endPos.value;
  }
  if (Number.isSafeInteger(transcriptTail.latestSwarmEndStep) && userPos?.kind === "step") {
    return userPos.value > transcriptTail.latestSwarmEndStep;
  }
  return false;
}

function hasFreshTranscriptGoalActivity(transcriptTail, state) {
  if (transcriptTail?.goalLifecycle !== "active") return false;
  const txKey = nonEmptyString(transcriptTail.latestGoalStartKey);
  const txStep = Number.isSafeInteger(transcriptTail.latestGoalStartStep)
    ? transcriptTail.latestGoalStartStep
    : null;
  if (!txKey && txStep === null) {
    return !(state?.goalClearedAfterKey || Number.isSafeInteger(state?.goalClearedAtStep));
  }
  return !isSwarmActivitySuperseded(
    txKey,
    txStep,
    nonEmptyString(state?.goalClearedAfterKey),
    Number.isSafeInteger(state?.goalClearedAtStep) ? state.goalClearedAtStep : null
  );
}

function mergeMonotonicClearPosition(prevKey, prevStep, candKey, candStep) {
  const pKey = nonEmptyString(prevKey);
  const pStep = Number.isSafeInteger(prevStep) ? prevStep : null;
  const cKey = nonEmptyString(candKey);
  const cStep = Number.isSafeInteger(candStep) ? candStep : null;
  if (!cKey && cStep === null) {
    return { key: pKey, step: pStep };
  }
  if ((pKey || pStep !== null) && isSwarmActivitySuperseded(cKey, cStep, pKey, pStep)) {
    return { key: pKey, step: pStep };
  }
  const nextStep = pStep !== null && cStep !== null ? Math.max(pStep, cStep) : cStep ?? pStep;
  const pPos = parseStepKeyPosition(pKey);
  const cPos = parseStepKeyPosition(cKey);
  let nextKey;
  if (pPos?.kind === "byte" && (!cKey || cPos?.kind === "step")) {
    nextKey = pKey;
  } else if (cPos?.kind === "byte") {
    nextKey = cKey;
  } else if (cKey && (!cPos || nextStep === null || (cPos.kind === "step" && cPos.value >= nextStep))) {
    nextKey = cKey;
  } else {
    nextKey = nextStep !== null ? `step:${nextStep}` : cKey || pKey;
  }
  return { key: nextKey, step: nextStep };
}

function isTranscriptGoalEnded(transcriptTail) {
  if (!transcriptTail || typeof transcriptTail !== "object") return false;
  if (transcriptTail.goalLifecycle === "active" || transcriptTail.goalLifecycle === "none") return false;
  if (transcriptTail.goalLifecycle === "ended") return true;
  const endKey = nonEmptyString(transcriptTail.latestGoalEndKey);
  const endStep = Number.isSafeInteger(transcriptTail.latestGoalEndStep) ? transcriptTail.latestGoalEndStep : null;
  const endReason = nonEmptyString(transcriptTail.latestGoalEndReason);
  if (!endKey && endStep === null && !endReason) return false;
  const startKey = nonEmptyString(transcriptTail.latestGoalStartKey);
  const startStep = Number.isSafeInteger(transcriptTail.latestGoalStartStep) ? transcriptTail.latestGoalStartStep : null;
  if (startKey || startStep !== null) {
    return isSwarmActivitySuperseded(startKey, startStep, endKey, endStep);
  }
  return true;
}

function isTranscriptUserTurnAfterGoalEnd(transcriptTail) {
  if (!isTranscriptGoalEnded(transcriptTail)) return false;
  if (transcriptTail.hasUserInputAfterGoalEnd === true) return true;
  const userPos = parseStepKeyPosition(nonEmptyString(transcriptTail.latestUserInputKey));
  const endPos = parseStepKeyPosition(nonEmptyString(transcriptTail.latestGoalEndKey));
  if (userPos && endPos && userPos.kind === endPos.kind) {
    return userPos.value > endPos.value;
  }
  if (Number.isSafeInteger(transcriptTail.latestGoalEndStep) && userPos?.kind === "step") {
    return userPos.value > transcriptTail.latestGoalEndStep;
  }
  return false;
}

function requestsMigration(text) {
  const migration = TEAMWORK_MIGRATION_RE.exec(text);
  if (!migration) return false;
  const preceding = text.slice(0, migration.index);
  // Discussing a migration or explicitly declining it should leave a normal chat alone.
  const explanation = /^(?:请问|什么是|(?:请|帮我)?(?:解释|介绍|比较|对比)|(?:what (?:is|are)|explain|compare|describe)\b)|(?:什么意思|是什么意思)|(?:只|仅)(?:解释|介绍|讨论)/i;
  const declined = /(?:不要|不用|不做|别|无需|不必)(?:做|实施|进行|启动)?\s*$|\b(?:skip|avoid|without|do not|don['’]t)(?:\s+(?:start|perform|do|attempt))?(?:\s+(?:the|a))?\s*$/i;
  return !explanation.test(text) && !declined.test(preceding);
}

const COMPACT_META_QUERY_RE =
  /^(?:请问\s*)?(?:什么是|啥是|为什么(?:要|需要)?|为何(?:要|需要)?|怎么(?:实现|做到|触发|工作|运作|用|使用)|如何(?:实现|做到|触发|工作|运作|用|使用)|(?:请|帮我)?(?:解释|介绍|说明|讲讲|对比|比较|科普)(?:一下)?)|(?:是什么(?:意思|原理|机制|功能|作用)|什么意思|什么原理|有什么(?:用|作用|区别|效果|影响|风险)|怎么(?:工作|运作|实现)|如何(?:工作|运作|实现)|原理是什么|区别是什么|会(?:不会)?(?:丢失|丢|影响|清除|清空)|支不支持|支持自动压缩(?:对话|会话|上下文)?吗|能不能自动压缩(?:对话|会话|上下文)?)|^(?:please\s+)?(?:what\s+(?:is|are|does)|why\s+(?:does|do|is|should|would)|how\s+(?:does|do|to\s+(?:implement|build|add|trigger))|explain|describe|compare)\b|\bdoes\s+(?:it|this|antigravity|the\s+plugin|agy-cmd)\s+support\b/i;

const COMPACT_DEV_META_CLAUSE_RE =
  /(?:支持|实现|开发|编写|新增|添加|修复|重构|排查|调试|测试|识别|接入|优化|设计)[^\n。！？!?;；]{0,16}(?:对话压缩|上下文压缩|会话压缩|压缩(?:对话|会话|上下文)(?:的)?(?:功能|需求|识别|逻辑|模块|钩子|正则|测试|bug|支持))|\b(?:implement|build|add|support|fix|debug|test|refactor|design|detect)\s+(?:(?:natural[- ]language\s+)?(?:conversation|session|context)\s+compact(?:ion|ing)?|compact(?:ion|ing)?\s+(?:detection|support|feature|hook|regex|bug|tests?))\b/i;

const COMPACT_DEV_VERB_PREFIX_RE =
  /(?:实现|开发|编写|写一个|新增|添加|增加|支持|识别|检测|接入|集成|改造|重构|修复|排查|调试|测试|验证|补充|补齐|设计|评审|审查|优化|关闭|禁用|取消|移除|删除|针对|关于)(?:一下|一个|一套)?\s*(?:对\s*)?(?:自动|自然语言)?(?:对话|会话|上下文)?\s*$/i;

const COMPACT_NON_CHAT_PREFIX_RE =
  /(?:函数|方法|请求|响应|渲染|绘制|执行|线程|协程|进程|业务|事务|安全|认证|图片|图像|照片|视频|音频|文件|日志|代码|文本|文章|段落|字符串|数据|表格|目录|压缩包|打包|构建|产物|镜像|数据库|内存|缓存|对象|变量|字段|参数|JSON|XML|CSS|JS|HTML|PNG|JPG|SVG|PDF|ZIP|GZIP|HTTP|React|Vue|Canvas|WebGL|Audio|Security|Request|Execution|Thread|Transaction)\s*$/i;

const COMPACT_ENGINEERING_SUFFIX_RE =
  /^\s*(?:(?:的\s*)?(?:功能|需求|特性|能力|模块|组件|逻辑|策略|算法|机制|方案|设计|架构|接口|API|钩子|正则|规则|代码|脚本|函数|方法|单测|测试|测试用例|用例|提示|文案|徽标|引导|支持|识别|接入|bug|报错|故障|问题|文档|说明|提案|图片|图像|视频|音频|文件|日志|包|对象|变量|字段|参数|缓存|表|池|菜单|之?前|以前)|(?:feature|requirement|capability|module|component|logic|strategy|algorithm|mechanism|design|api|hook|regex|rule|code|script|function|test|tests|spec|prompt|badge|support|detection|bug|error|issue|doc|docs|pr|pool|stack|cookie|cookies|token|tokens|id|ids|store|cache|table|timeout|object|var|variable|struct|menu|manager|provider|file|files|image|images|video|audio|log|logs|zip|gzip|archive|bundle|payload|response|request|data|json|xml|css|html)\b)/i;

const COMPACT_NEGATION_PREFIX_RE =
  /(?:不要|别|不用|不必|无需|勿|请勿|暂不|先不|先别|不(?:想|要|必|用)|拒绝|禁止|避免)(?:\s*(?:现在|立刻|马上|帮我|给我|先|去))?\s*$|\b(?:do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to|without|before\s+(?:we\s+|you\s+|i\s+)?|not\s+(?:going\s+to|ready\s+to|want\s+to))\s*(?:need\s+to\s+)?$/i;

const COMPACT_ALREADY_DONE_PREFIX_RE =
  /(?:刚|刚刚|已经|已|刚才)(?:完成|做完)?\s*$|\b(?:just|already|after|post)[- ]?$/i;

const COMPACT_ZH_TARGET =
  "(?:本次|当前|这个|这次|本轮|现在(?:的)?|前面(?:的)?|之前(?:的)?|整[个段]?|这段|这轮|历史)?(?:(?:对话|会话)(?:的)?(?:上下文(?:窗口|空间|历史)?|历史|记录|内容)?|上下文(?:窗口|空间|历史)?|聊天(?:记录|历史)(?:上下文)?)";

const COMPACT_REQUEST_PATTERNS = [
  // Chinese V+O: 压缩本次对话 / 精简当前上下文 / 折叠聊天历史
  new RegExp(`(?:压缩|精简|折叠|浓缩|瘦身)(?:一下|下|掉)?\\s*${COMPACT_ZH_TARGET}`, "i"),
  // Chinese O+V: 把本次对话压缩一下 / 给上下文瘦个身 / 把当前会话总结并释放上下文
  new RegExp(
    `(?:把|将|给)\\s*${COMPACT_ZH_TARGET}\\s*(?:再|先|直接|赶紧|立刻|马上)?(?:压缩|精简|折叠|浓缩|瘦(?:个)?身|总结并(?:压缩|精简|释放(?:上下文|空间)?))(?:一下|下|掉)?`,
    "i"
  ),
  // Chinese summarize-and-free / release context window (always requires an explicit chat/context target)
  /(?:(?:总结|概括|归档|归纳|清理|整理)(?:一下)?(?:前面|之前|本次|当前|这个|历史)?(?:的)?(?:对话(?:历史|记录|内容)?|会话(?:历史|记录|内容)?|上下文(?:窗口|空间|历史)?|聊天(?:记录|历史))\s*(?:并|然后|并且|再|以|来)\s*(?:压缩|精简|释放(?:一下)?(?:上下文(?:窗口|空间)?|空间)?|腾(?:出|一下)?(?:上下文(?:窗口|空间)?|空间)?)|(?:总结|概括|归档|归纳|清理|整理)(?:一下)?\s*(?:并|然后|并且|再|以|来)\s*(?:压缩(?:一下)?(?:本次|当前|这个)?(?:对话|会话|上下文)|释放(?:一下)?(?:本次|当前|这个)?上下文(?:窗口|空间)?|腾(?:出|一下)?(?:本次|当前|这个)?上下文(?:窗口|空间)?)|(?:释放|腾出|腾一下|精简释放)(?:一下)?\s*(?:(?:本次|当前|这个|这轮)?上下文(?:窗口|空间)?|对话(?:上下文|窗口|空间)))/i,
  // Chinese long/bloated context + compact action
  /(?:(?:本次|当前|这个|这段)?(?:对话|会话|上下文|聊天(?:记录|历史)?|窗口))\s*(?:已经)?(?:太长|很长|过长|太占(?:空间|token)|快满|满了|快爆|爆了|逼近上限|快到上限|超限)(?:了)?[^。！？!?\n;；]{0,20}?(?:(?:压缩|精简|折叠|瘦(?:个)?身|释放(?:上下文|空间)?)(?:一下|下)?|总结(?:一下)?并(?:压缩|释放))/i,
  // English verb + conversation/session/context target
  /\b(?:compact|compress|condense|shrink|trim|prune)\s+(?:this\s+|the\s+|our\s+|my\s+|current\s+)?(?:conversation|session|chat(?:\s+history)?|thread|context(?:\s+(?:window|history|length))?)\b/i,
  // English summarize-and-compact / free up context
  /\b(?:summarize\s+(?:(?:this|the|our)\s+(?:conversation|session|chat|context)\s+)?and\s+(?:compact|compress|free\s+up\s+(?:the\s+)?context(?:\s+(?:window|space))?)|free\s+up\s+(?:the\s+|some\s+|my\s+|our\s+)?context(?:\s+(?:window|space))?)\b/i,
  // English long/full context + compact action
  /\b(?:conversation|session|chat|context(?:\s+window)?)\s+(?:is\s+)?(?:getting\s+)?(?:too\s+)?(?:long|full|huge|bloated|large|near(?:ing)?\s+(?:the\s+)?limit)[^.!?\n;]{0,40}\b(?:compact|compress|condense|shrink|free\s+up)\b/i
];

const COMPACT_FILLER_ONLY_RE =
  /^(?:吧|一下|下|了|哦|呀|啊|呢|好吗|行吗|可以吗|吗|谢谢|多谢|麻烦了|thanks|thank\s+you|please|pls|now|ok|okay)[。.!！?？\s]*$/i;

const COMPACT_PREFIX_FOCUS_RE =
  /(?:保留|记住|重点(?:保留|记住)?|强调|\b(?:keep|preserve|retain|focus\s+on)\b)/i;

function stripForCompactIntent(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  return rawText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\r\n]+`/g, " ")
    .replace(/\[[^\]]{1,240}\]\(https?:\/\/[^)\s]+\)/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanCompactFocusHint(rawTail) {
  if (typeof rawTail !== "string" || !rawTail.trim()) return "";
  let cleaned = rawTail
    .replace(/^(?:[，,、:：;；。.!！?？\s]+|(?:吧|一下|下|了|好吗|行吗|可以吗|吗|谢谢|多谢|please|pls|thanks|thank\s+you|now)(?=[，,、:：;；。.!！?？\s]|$))+/gi, "")
    .replace(/[。.!！?？\s]+$/g, "")
    .trim();
  if (!cleaned || cleaned.length < 4 || COMPACT_FILLER_ONLY_RE.test(cleaned)) {
    return "";
  }
  return sanitizeSnippet(cleaned, 120);
}

function detectCompactConversationRequest(rawText) {
  const cleaned = stripForCompactIntent(rawText);
  if (!cleaned) return { requested: false, focusHint: "" };
  if (POST_COMPACT_RESUME_RE.test(cleaned)) return { requested: false, focusHint: "" };
  if (COMPACT_META_QUERY_RE.test(cleaned)) return { requested: false, focusHint: "" };

  const sentences = cleaned.split(/(?:[。！？!?\n;；]+|\.(?=\s|$))/);
  for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
    const sentence = sentences[sIdx].trim();
    if (!sentence) continue;
    if (COMPACT_META_QUERY_RE.test(sentence) || COMPACT_DEV_META_CLAUSE_RE.test(sentence)) {
      continue;
    }
    for (const re of COMPACT_REQUEST_PATTERNS) {
      const m = re.exec(sentence);
      if (!m) continue;
      const prefix = sentence.slice(0, m.index);
      const suffix = sentence.slice(m.index + m[0].length);
      if (
        COMPACT_NEGATION_PREFIX_RE.test(prefix) ||
        COMPACT_ALREADY_DONE_PREFIX_RE.test(prefix) ||
        COMPACT_DEV_VERB_PREFIX_RE.test(prefix) ||
        COMPACT_NON_CHAT_PREFIX_RE.test(prefix) ||
        COMPACT_ENGINEERING_SUFFIX_RE.test(suffix)
      ) {
        continue;
      }
      // Also guard against non-chat prefixes immediately preceding the target noun inside V+O matches
      if (/(?:函数|请求|渲染|执行|线程|图片|视频|音频|文件|日志|代码|JSON|React|Vue|Canvas)上下文/i.test(m[0])) {
        continue;
      }
      const restSentences = sentences
        .slice(sIdx + 1)
        .map((s) => s.trim())
        .filter(Boolean)
        .join("；");
      const rawTail = [suffix.trim(), restSentences].filter(Boolean).join("；");
      let focusHint = cleanCompactFocusHint(rawTail);
      if (!focusHint && COMPACT_PREFIX_FOCUS_RE.test(prefix)) {
        const preClause = prefix.replace(/[，,、:：;；\s]+$/, "").trim();
        focusHint = cleanCompactFocusHint(preClause);
      }
      return { requested: true, focusHint };
    }
  }
  return { requested: false, focusHint: "" };
}

const REAL_CMD_ERROR_RE =
  /(?:command not found|not recognized|No such file|SyntaxError|TypeError|fatal:|error:\s|Traceback \(most recent call last\))/i;

const BG_RUNNING_RE =
  /^(?:Tool is running as a background task|Command is still running in background)/i;

function decodeCliFilterToken(encoded) {
  if (!encoded || typeof encoded !== "string") return "";
  try {
    if (encoded.startsWith("b:")) {
      return Buffer.from(encoded.slice(2), "base64url").toString("utf8").trim();
    }
    return Buffer.from(encoded, "base64").toString("utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Unwrap agy-dart PreToolUse.overwrite `cli-filter.mjs --orig-b64 ... --b64 ...` commands
 * so VERIFY_CMD_RE, benign search exit-1 detection, and read-only checks see the real command.
 */
export function unwrapCliFilterCommand(rawCmd) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) return "";
  const trimmed = rawCmd.trim();
  if (!/cli-filter\.mjs/i.test(trimmed)) return trimmed;

  const origMatch = trimmed.match(/--orig-b64\s+([^\s"']+)/);
  if (origMatch) {
    const decoded = decodeCliFilterToken(origMatch[1]);
    if (decoded) return decoded;
  }
  const b64Match = trimmed.match(/--b64\s+([^\s"']+)/);
  if (b64Match) {
    const decoded = decodeCliFilterToken(b64Match[1]);
    if (decoded) return decoded;
  }
  return trimmed;
}

function isBenignSearchCommand(cmdStr) {
  const inner = stripLeadingCdAndRedirect(cmdStr);
  if (!inner) return false;
  if (!SHELL_CHAIN_RE.test(inner) && NON_FAILURE_EXIT1_CMD_RE.test(inner)) {
    return true;
  }
  return hasTrailingBenignSearchPipe(cmdStr);
}

function classifyCommandFailurePhase(errorText, bodyText, rawCmd = "") {
  const combined = `${errorText || ""}\n${bodyText || ""}`;
  if (COMPILE_FAILURE_RE.test(combined)) return "compile";
  if (RUNTIME_FAILURE_RE.test(combined)) return "runtime";
  const cleanedCmd = stripLeadingCdAndRedirect(rawCmd);
  if (cleanedCmd && PURE_STATIC_CHECK_CMD_RE.test(cleanedCmd)) return "compile";
  return "unknown";
}

function isMissingTargetInvocationError(errorText, bodyText) {
  const combined = `${errorText || ""}\n${bodyText || ""}`;
  if (
    COMPILE_FAILURE_RE.test(combined) ||
    RUNTIME_FAILURE_RE.test(combined) ||
    ANY_TEST_FAIL_SUMMARY_RE.test(combined)
  ) {
    return false;
  }
  return MISSING_TARGET_INVOCATION_RE.test(combined);
}

function extractErrorText(payload = {}) {
  const direct = nonEmptyString(payload.error);
  if (direct) return direct;
  const candidates = [payload.toolResponse, payload.tool_response, payload.response, payload.result, payload.toolCall?.result];
  for (const c of candidates) {
    if (c && typeof c === "object" && nonEmptyString(c.error)) {
      return nonEmptyString(c.error);
    }
  }
  return "";
}

function extractResponseText(payload = {}) {
  const candidates = [
    payload.toolResponse,
    payload.tool_response,
    payload.response,
    payload.result,
    payload.output,
    payload.toolCall?.result,
    payload.toolCall?.output
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
    if (c && typeof c === "object") {
      if (typeof c.text === "string" && c.text.trim()) return c.text;
      if (Array.isArray(c.content)) {
        const joined = c.content
          .map((item) => (typeof item?.text === "string" ? item.text : ""))
          .filter(Boolean)
          .join("\n");
        if (joined.trim()) return joined;
      }
    }
  }
  return "";
}

function hasExplicitErrorFlag(payload = {}) {
  if (payload.isError === true || payload.is_error === true) return true;
  if (nonEmptyString(payload.error)) return true;
  const candidates = [payload.toolResponse, payload.tool_response, payload.response, payload.result, payload.toolCall?.result];
  for (const c of candidates) {
    if (c && typeof c === "object" && (c.isError === true || c.is_error === true)) {
      return true;
    }
  }
  return false;
}

function isBenignSearchExit1(isBenignCmd, errorText, bodyText) {
  if (!isBenignCmd) return false;
  const combined = `${errorText}\n${bodyText}`;
  if (REAL_CMD_ERROR_RE.test(combined) || /\berror\s+TS\d{3,5}\s*:/i.test(combined)) {
    return false;
  }
  if (/exit(?:ed)?(?:\s+with)?\s*(?:status|code)\s*:?\s*1\b/i.test(combined)) {
    return true;
  }
  return false;
}

function extractEditRawPaths(bareTool, args = {}) {
  const paths = new Set();
  const addPath = (raw) => {
    if (typeof raw !== "string") return;
    const s = raw.trim().replace(/^(['"])([\s\S]+)\1$/, "$2").trim();
    if (s) paths.add(s);
  };
  if (bareTool === "apply_edits") {
    const editsArr = Array.isArray(args.edits) ? args.edits : parseMaybeJson(args.edits);
    if (Array.isArray(editsArr)) {
      for (const e of editsArr) {
        addPath(e?.path);
      }
    }
  } else {
    addPath(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath ?? args.absolutePath);
  }
  return [...paths];
}

const MUTATING_SHELL_RE =
  /(?:\bgit\s+(?:apply|checkout|restore|reset|cherry-pick|revert|mv|rm)\b|\bpatch\b|\bsed\s+-i\b|\bperl\s+-[a-z]*p[a-z]*i\b|\b(?:Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Remove-Item|cp|mv|rm|tee)\b|(?:^|[^0-9&])>>?\s*[^\s&|;]+)/i;

function extractEditFiles(bareTool, args = {}) {
  const out = [];
  const push = (raw) => {
    const label = shortFileLabel(raw);
    if (label && !out.includes(label)) out.push(label);
  };
  if (bareTool === "apply_edits") {
    const editsArr = Array.isArray(args.edits) ? args.edits : parseMaybeJson(args.edits);
    if (Array.isArray(editsArr)) {
      for (const e of editsArr) {
        if (e && e.path) push(e.path);
        if (out.length >= 4) break;
      }
    }
  } else {
    push(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath ?? args.absolutePath);
  }
  return out;
}

function extractCommandString(bareTool, args = {}) {
  if (bareTool === "run_command") {
    const raw = String(args.CommandLine ?? args.commandLine ?? args.command ?? "").trim();
    return unwrapCliFilterCommand(raw);
  }
  if (bareTool === "run_checks") {
    const parsedCmds = Array.isArray(args.commands) ? args.commands : parseMaybeJson(args.commands);
    const cmds = Array.isArray(parsedCmds) ? parsedCmds : [];
    return cmds
      .map((c) => (typeof c === "string" ? c : c?.name || c?.command || ""))
      .filter(Boolean)
      .slice(0, 3)
      .join(", ");
  }
  return "";
}

function extractRunChecksItems(args = {}, deliveryTestCommand = "", fallbackCwd = "", workspaceRoots = [], fsCache = null) {
  const parsedCmds = Array.isArray(args.commands) ? args.commands : parseMaybeJson(args.commands);
  const cmds = Array.isArray(parsedCmds) ? parsedCmds : [];
  const rawBaseCwd = nonEmptyString(args.cwd ?? args.Cwd);
  const baseCwd = resolveCommandPackageDir("", rawBaseCwd, fallbackCwd, workspaceRoots, fsCache) || rawBaseCwd || fallbackCwd;
  const out = [];
  for (const c of cmds.slice(0, 12)) {
    const rawCmd = unwrapCliFilterCommand(typeof c === "string" ? c : String(c?.command || "").trim());
    const rawName = typeof c === "object" && c ? nonEmptyString(c.name) : "";
    const rawItemCwd = (typeof c === "object" && c ? nonEmptyString(c.cwd ?? c.Cwd) : "") || rawBaseCwd;
    const itemCwd =
      resolveCommandPackageDir(rawCmd, rawItemCwd, baseCwd || fallbackCwd, workspaceRoots, fsCache) ||
      rawItemCwd ||
      baseCwd;
    const label = sanitizeSnippet(rawName || rawCmd, 64);
    if (!label && !rawCmd) continue;
    const matchesCustom = Boolean(
      rawCmd && deliveryTestCommand && matchesCustomCheckCommand(rawCmd, deliveryTestCommand)
    );
    const isVerify = Boolean(rawCmd && (hasVerifyCommand(rawCmd) || matchesCustom));
    const isReadOnly = Boolean(rawCmd && isReadOnlyInspectCommand(rawCmd));
    const isFakeGreen = Boolean(rawCmd && detectFakeGreenTestCommand(rawCmd));
    const isFilteredSubset = Boolean(rawCmd && isVerify && isFilteredTestSubsetCommand(rawCmd));
    out.push({ label, cmd: sanitizeSnippet(rawCmd, 240), cwd: itemCwd, isVerify, isReadOnly, isFakeGreen, isFilteredSubset });
  }
  return out;
}

function normalizeCheckLabel(label) {
  return normalizeRunChecksLabel(sanitizeSnippet(String(label || ""), 80));
}

function parseRunChecksItemStatuses(body) {
  if (typeof body !== "string" || !body) return { passedLabels: [], failedLabels: [] };
  const hasFullSections = /^## \[(?:PASS|FAIL|ERROR|TIMEOUT)[^\]]*\]\s+/im.test(body);
  const re = hasFullSections
    ? /^## \[(PASS|FAIL|ERROR|TIMEOUT)[^\]]*\]\s+(.+?)\s*$/gim
    : /^-\s*\[(PASS|FAIL|ERROR|TIMEOUT)[^\]]*\]\s+(.+?)\s*$/gim;
  const passedLabels = [];
  const failedLabels = [];
  for (const m of body.matchAll(re)) {
    const status = String(m[1] || "").toUpperCase();
    const clean = normalizeCheckLabel(m[2]);
    if (!clean) continue;
    if (status === "PASS") passedLabels.push(clean);
    else failedLabels.push(clean);
  }
  return { passedLabels, failedLabels };
}

function extractErrorSignature(errorText, bodyText) {
  const src = errorText || bodyText;
  if (!src) return "";
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const prioritized =
    lines.find((l) => /(?:Error|Exception|FAIL|exit(?:ed)?(?:\s+with)?\s*(?:status|code)|AssertionError|TypeError|SyntaxError|Traceback)/i.test(l)) ||
    lines[0] ||
    "";
  return sanitizeSnippet(prioritized, 64);
}

// Windows PowerShell can report exit 1 when a successful test runner wrote progress to stderr.
// Only accept complete runner summaries, and check all earlier suites for failures first.
function hasSuccessfulNativeTestSummary(output, errorText) {
  output = stripVTControlCharacters(output);
  if (!/^[ \t]*\+[ \t]+FullyQualifiedErrorId[ \t]*:[ \t]*NativeCommandError[ \t]*\r?$/im.test(output)) return false;
  if (errorText && !/^(?:(?:command|process)\s+)?exit(?:ed)?(?:\s+with)?(?:\s+(?:code|status))?\s*:?\s*1\.?$/i.test(errorText.trim())) return false;
  const runnerFailure = /^[ \t]*(?:FAILED\b|(?:ERROR|FAIL):[ \t]+|(?:[ℹ#][ \t]+)?(?:fail|cancelled)[ \t]+[1-9]\d*\b|✖[ \t]+|not ok[ \t]+\d+\b|Bail out!)/im;
  const processFailure = /^[ \t]*(?:Segmentation fault\b|Fatal Python error:|npm (?:ERR!|error)\s|(?:(?:Command|Process) )?exit(?:ed)?(?: with)? (?:code|status)[ \t]*:?[ \t]*[1-9]\d*\b)/im;
  if (REAL_CMD_ERROR_RE.test(output) || runnerFailure.test(output) || processFailure.test(output)) return false;
  const summary = output.replace(/\r\n/g, "\n").trimEnd()
    .replace(/\n[ \t]*<\/SYSTEM_MESSAGE>$/i, "").trimEnd()
    .replace(/\n[ \t]*Log:[ \t]+file:\/\/\/[^\n]+$/i, "").trimEnd();
  const unittestSummary = /(?:^|\n)Ran [1-9]\d* tests? in \d+(?:\.\d+)?s\n(?:[ \t]*\n)*OK(?: \((?:skipped|expected failures)=\d+(?:, (?:skipped|expected failures)=\d+)*\))?$/;
  const nodeSummary = /(?:^|\n)([ℹ#]?[ \t]*)pass [1-9]\d*\n\1fail 0(?:\n\1(?:cancelled 0|(?:skipped|todo) \d+|duration_ms \d+(?:\.\d+)?))*$/;
  return unittestSummary.test(summary) || nodeSummary.test(summary);
}

const PRE_TOOL_HOOK_OR_PERMISSION_DENIED_RE =
  /^(?:Encountered error in (?:tool|step) execution:\s*)?(?:tool call denied by pre-tool hook:|permission check failed for\b)/i;

function classifyCommandOutcome(bareTool, isBenignCmd, errorText, rawResponseText, explicitError, checkMeta = null, isVerify = false, rawCmd = "") {
  const body = stripTranscriptStepHeaders(rawResponseText);

  if (BG_RUNNING_RE.test(body) && !explicitError) {
    return { backgroundRunning: true, failed: false, errSig: "" };
  }

  // Commands blocked before execution by a PreToolUse hook or host permission denial
  // never ran: never record them as real test/verify failures and never clear prior failures.
  if (typeof errorText === "string" && PRE_TOOL_HOOK_OR_PERMISSION_DENIED_RE.test(errorText.trim())) {
    return { backgroundRunning: false, terminal: false, failed: false, nonExecuted: true, errSig: "" };
  }

  let failed = false;
  let terminal = false;
  let failedIsVerify;
  let passedLabels = null;
  let failedLabels = null;
  if (bareTool === "run_checks") {
    let failedCnt = null;
    let passedCnt = null;
    const m = body.match(/^Checks:\s*(\d+)\/(\d+)\s+passed(?:,\s*(\d+)\s+failed)?/m);
    if (m) {
      passedCnt = Number(m[1]);
      const totalCnt = Number(m[2]);
      failedCnt = m[3] ? Number(m[3]) : Math.max(0, totalCnt - passedCnt);
      failed = failedCnt > 0 || totalCnt === 0;
      terminal = m.index === 0 && totalCnt > 0 && (failedCnt > 0 || (passedCnt === totalCnt && !explicitError));
    } else {
      failed = explicitError || /## \[(?:FAIL|ERROR|TIMEOUT)/i.test(body);
    }

    if (!explicitError && Array.isArray(checkMeta) && checkMeta.length > 0) {
      const parsed = parseRunChecksItemStatuses(body);
      if (parsed.passedLabels.length > 0 && (passedCnt === null || parsed.passedLabels.length === passedCnt)) {
        passedLabels = parsed.passedLabels;
      }
      const failCountMatches =
        parsed.failedLabels.length > 0 && (failedCnt === null || parsed.failedLabels.length === failedCnt);
      if (failed && failCountMatches) {
        failedLabels = parsed.failedLabels;
        const matchedGroups = parsed.failedLabels.map((lbl) =>
          checkMeta.filter((item) => normalizeCheckLabel(item?.l) === lbl)
        );
        if (matchedGroups.every((grp) => grp.length > 0)) {
          if (matchedGroups.every((grp) => grp.every((item) => item.ro === 1))) {
            failed = false;
          } else {
            failedIsVerify = matchedGroups.some((grp) => grp.some((item) => item.v === 1));
          }
        }
      }
    }
  } else {
    // Check Antigravity's leading exit-code banner FIRST so stdout content cannot spoof pass/fail
    const headExitMatch = body.match(/^Command exited with code\s+(\d+)\.?/i);
    if (headExitMatch) {
      const code = Number(headExitMatch[1]);
      terminal = !explicitError || code !== 0;
      if (code === 0) {
        failed = explicitError && !isBenignSearchExit1(isBenignCmd, errorText, body);
      } else if (code === 1) {
        const powerShellProgress = isVerify && hasSuccessfulNativeTestSummary(body.slice(headExitMatch[0].length), errorText);
        failed = !powerShellProgress && !isBenignSearchExit1(isBenignCmd, errorText, body);
      } else {
        failed = true;
      }
    } else if (explicitError) {
      failed = !isBenignSearchExit1(isBenignCmd, errorText, body);
    } else if (/Command exited with code 0\b/i.test(body)) {
      failed = false;
    } else if (/(?:Command exited with code|exit(?:ed)?(?:\s+with)?\s*(?:status|code))\s*:?\s*[1-9]\d*/i.test(body)) {
      failed = !isBenignSearchExit1(isBenignCmd, errorText, body);
    } else if (/(?:## \[(?:FAIL|ERROR|TIMEOUT)|Verify \[(?:FAIL|TIMEOUT))/i.test(body)) {
      failed = true;
    }
  }

  const failurePhase = failed ? classifyCommandFailurePhase(errorText, body, rawCmd) : "unknown";
  const missingTargetError = Boolean(
    failed && !isBenignCmd && failurePhase === "unknown" && isMissingTargetInvocationError(errorText, body)
  );
  return {
    backgroundRunning: false,
    terminal,
    failed,
    ...(failed && failurePhase !== "unknown" ? { failurePhase } : {}),
    ...(missingTargetError ? { missingTargetError: true } : {}),
    ...(failedIsVerify !== undefined ? { failedIsVerify } : {}),
    ...(Array.isArray(passedLabels) && passedLabels.length > 0 ? { passedLabels } : {}),
    ...(Array.isArray(failedLabels) && failedLabels.length > 0 ? { failedLabels } : {}),
    errSig: failed ? extractErrorSignature(errorText, body) : ""
  };
}

function parseApplyEditsPartialReceipt(body) {
  if (typeof body !== "string" || !/Partial edit applied\b/i.test(body)) {
    return { isPartial: false, writtenCount: null, appliedFiles: null };
  }
  const countMatch = body.match(/Partial edit applied\s*\(\s*(\d+)\s*\/\s*(\d+)\s+file\(s\)\s+written/i);
  const writtenCount = countMatch ? Number(countMatch[1]) : null;
  if (writtenCount === 0) {
    return { isPartial: true, writtenCount: 0, appliedFiles: [] };
  }
  const appliedHeader = /^Applied:\s*$/im.exec(body);
  if (!appliedHeader) {
    return { isPartial: true, writtenCount, appliedFiles: null };
  }
  const rest = body.slice(appliedHeader.index + appliedHeader[0].length).replace(/^\r?\n/, "");
  const appliedFiles = [];
  for (const line of rest.split(/\r?\n/)) {
    if (!line.trim()) break;
    const bullet = line.match(/^\s*-\s+(.+)$/);
    if (!bullet) break;
    const item = bullet[1]
      .trim()
      .replace(/:\s+(?:updated|created|modified|edited|replaced)\b.*$/i, "")
      .replace(/:\s+lines\s+[+-]?\d+.*$/i, "")
      .trim();
    if (item) appliedFiles.push(item);
  }
  return {
    isPartial: true,
    writtenCount,
    appliedFiles: appliedFiles.length > 0 ? appliedFiles : null
  };
}

function classifyEditOutcome(bareTool, hasArtifactMeta, looksLikePlanPath, errorText, rawResponseText, explicitError) {
  const body = stripTranscriptStepHeaders(rawResponseText);
  const combinedErr = `${errorText}\n${body}`.trim();

  const partialReceipt =
    bareTool === "apply_edits"
      ? parseApplyEditsPartialReceipt(body)
      : { isPartial: false, writtenCount: null, appliedFiles: null };

  const explicitlyApplied =
    bareTool === "apply_edits" &&
    (/^\s*Applied edits to [1-9]\d* file\(s\):/im.test(body) ||
      (partialReceipt.isPartial && partialReceipt.writtenCount !== 0));

  const abortedNoWrite =
    !explicitlyApplied &&
    /^\s*(?:(?:Atomic edit aborted|Edit aborted|Validation failed)\s*\(0 files modified\)|Write failed \(changes rolled back\)|Encountered error in step execution|Tool error \(|Error(?:\s*\[[A-Z0-9_]+\])?:)/i.test(
      body
    );

  const editFailed = !explicitlyApplied && (explicitError || abortedNoWrite);
  const planModeWriteBlocked =
    editFailed &&
    WRITE_ONLY_TOOLS.has(bareTool) &&
    (PLAN_MODE_BLOCK_RE.test(combinedErr) ||
      ((hasArtifactMeta || looksLikePlanPath) && ARTIFACT_READONLY_RE.test(combinedErr)));

  let verifyResult = null;
  if (bareTool === "apply_edits" && !abortedNoWrite) {
    const verifyMatch = body.match(/Verify \[(PASS|FAIL|TIMEOUT)[^\]]*\]/i);
    if (verifyMatch) {
      const status = verifyMatch[1].toUpperCase();
      const verifyFailed = status !== "PASS";
      const verifyPhase = verifyFailed ? classifyCommandFailurePhase(errorText, body) : "unknown";
      verifyResult = {
        failed: verifyFailed,
        ...(verifyFailed && verifyPhase !== "unknown" ? { failurePhase: verifyPhase } : {}),
        errSig: verifyFailed ? extractErrorSignature(errorText, body) : ""
      };
    }
  }

  // A blank, partial or still-running result is insufficient for the approved
  // plan ledger. Older failure counters intentionally retain their old contract.
  let applied = false;
  if (!editFailed) {
    if (bareTool === "apply_edits") applied = /^Applied edits to [1-9]\d* file\(s\):/i.test(body);
    else if (WRITE_ONLY_TOOLS.has(bareTool)) applied = /^(?:Created file\b|File (?:successfully )?created\b|Successfully created\b|Appended (?:to )?file\b|Overwrote file\b)/i.test(body);
    else applied = /^(?:Made [1-9]\d* replacements? in\b|Applied [1-9]\d* edits?\b|Successfully (?:edited|modified|replaced|applied|updated)\b|(?:File|The file)\b[^\r\n]{0,500}\b(?:edited|modified|updated)|Applied (?:the )?(?:edit|change))/i.test(body);
  }
  return { editFailed, abortedNoWrite, planModeWriteBlocked, verifyResult, applied, partialReceipt };
}

export { isTrackableToolPayload };

/**
 * Classify a PostToolUse hook payload into 0..2 lightweight tracking events.
 * Read-only tools return [] (zero disk I/O).
 * When Antigravity omits `toolResponse` in PostToolUse, marks `pending: true`
 * if `transcriptStep` wasn't flushed yet (or is still RUNNING), so PreInvocation
 * resolves the authoritative outcome from `transcript.jsonl`.
 */
const BG_TASK_ID_STEP_RE = /\btask\s+id\s*:\s*[^\s\r\n]*\/task-(\d+)\b/i;

export function classifyToolEvents(payload, nowMs = Date.now(), options = {}) {
  if (!payload || typeof payload !== "object") return [];
  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : {};
  const { bareTool, effectiveArgs } = normalizeBareTool(toolCall.name, toolCall.args || {});
  if (!bareTool) return [];

  const stepIdx = parseNonNegInt(payload.stepIdx ?? payload.step_idx);
  const transcriptStep = stepIdx === null ? null : options.transcriptStep || null;
  const hasTranscriptPath = Boolean(options.hasTranscriptPath || nonEmptyString(payload.transcriptPath ?? payload.transcript_path));

  const payloadErrorText = extractErrorText(payload);
  const payloadResponseText = extractResponseText(payload);
  const payloadExplicitError = hasExplicitErrorFlag(payload);

  // Merge transcriptStep only when PostToolUse payload omitted toolResponse (real Antigravity runtime)
  const stepIsRunning =
    transcriptStep &&
    (transcriptStep.status === "RUNNING" || BG_RUNNING_RE.test(stripTranscriptStepHeaders(transcriptStep.content || "")));
  const useTranscriptStep = Boolean(!payloadResponseText && transcriptStep && !stepIsRunning);

  const errorText = payloadErrorText || (useTranscriptStep ? nonEmptyString(transcriptStep.error) : "");
  const responseText = payloadResponseText || (useTranscriptStep ? String(transcriptStep.content || "") : "");
  const explicitError =
    payloadExplicitError || (useTranscriptStep && (transcriptStep.status === "ERROR" || Boolean(nonEmptyString(transcriptStep.error))));

  const needsPreInvocationResolve = Boolean(
    hasTranscriptPath && stepIdx !== null && !payloadResponseText && !useTranscriptStep
  );
  const extractedCmd = extractCommandString(bareTool, effectiveArgs);
  const fsCache = createFsProbeCache();
  const planEvidence = options.plan && planToolEvidence(
    options.plan, bareTool, effectiveArgs, payload, extractedCmd, fsCache
  );
  const deliveryEvidence = options.deliveryGate
    ? deliveryGateToolEvidence(
        options.deliveryGate,
        bareTool,
        effectiveArgs,
        payload,
        extractedCmd,
        options.deliveryTestCommand || "",
        fsCache
      )
    : null;
  const planFields = {
    ...(planEvidence ? { planEvidence } : {}),
    ...(deliveryEvidence ? { deliveryEvidence } : {})
  };
  const hasVerificationEvidence = Boolean(planEvidence || deliveryEvidence);

  // 1. Edit / write tools (including apply_edits with optional inline verify)
  if (EDIT_TOOL_NAMES.has(bareTool)) {
    if (bareTool === "apply_edits" && effectiveArgs.dryRun === true) {
      return [];
    }

    const files = extractEditFiles(bareTool, effectiveArgs);
    const editPaths = extractEditRawPaths(bareTool, effectiveArgs);
    const hasArtifactMeta = hasMeaningfulArtifactMeta(effectiveArgs.ArtifactMetadata ?? effectiveArgs.artifactMetadata);
    const targetRaw = String(
      effectiveArgs.Path ?? effectiveArgs.path ?? effectiveArgs.TargetFile ?? effectiveArgs.targetFile ?? ""
    );
    const looksLikePlanPath = isBrainArtifactPlanPath(targetRaw);
    const hasVerify = Boolean(bareTool === "apply_edits" && effectiveArgs.verify);
    const verifyCmd = hasVerify
      ? typeof effectiveArgs.verify === "string"
        ? effectiveArgs.verify
        : String(effectiveArgs.verify?.command || "")
      : "";
    const wsRoots = Array.isArray(payload.workspacePaths ?? payload.workspace_paths)
      ? payload.workspacePaths ?? payload.workspace_paths
      : Array.isArray(options.workspacePaths)
        ? options.workspacePaths
        : [];
    const payloadCwd = nonEmptyString(payload.cwd);

    const editOutcome = classifyEditOutcome(
      bareTool,
      hasArtifactMeta,
      looksLikePlanPath,
      errorText,
      responseText,
      explicitError
    );

    const emitInlineVerify = Boolean(hasVerify && editOutcome.verifyResult);
    // A timestamp alone cannot distinguish two edits in the same millisecond.
    const inlineBatch = emitInlineVerify && hasVerificationEvidence && stepIdx === null
      ? { inlineBatch: crypto.randomUUID() } : {};
    const pendingEdit = Boolean(
      needsPreInvocationResolve && (bareTool === "apply_edits" || !explicitError)
    );
    const editCwd = nonEmptyString(effectiveArgs.cwd ?? effectiveArgs.Cwd) || payloadCwd;
    const rawVerifyCwd =
      hasVerify && typeof effectiveArgs.verify === "object" && effectiveArgs.verify
        ? nonEmptyString(effectiveArgs.verify.cwd ?? effectiveArgs.verify.Cwd)
        : "";
    const resolvedVerifyBaseDir =
      rawVerifyCwd && editCwd && !path.isAbsolute(rawVerifyCwd)
        ? path.resolve(editCwd, rawVerifyCwd)
        : rawVerifyCwd || editCwd;
    const verifyRunDir = hasVerify
      ? resolveCommandPackageDir(verifyCmd, resolvedVerifyBaseDir, payloadCwd, wsRoots) || resolvedVerifyBaseDir
      : "";
    const verifyScopeMeta =
      hasVerify && verifyCmd
        ? extractVerifyScopes(verifyCmd, resolvedVerifyBaseDir, payloadCwd, wsRoots, options.deliveryTestCommand || "")
        : null;
    const verifyScopes =
      verifyScopeMeta && verifyScopeMeta.scopes.length > 0 ? verifyScopeMeta.scopes : null;
    const verifyIsChain = Boolean(verifyScopeMeta?.isVerifyChain);

    const rawWeakening =
      !hasArtifactMeta && !looksLikePlanPath && (!editOutcome.editFailed || pendingEdit)
        ? detectTestAssertionWeakeningDetails(bareTool, effectiveArgs, { cwd: editCwd })
        : null;
    const integrityEdit =
      !hasArtifactMeta && !looksLikePlanPath && (!editOutcome.editFailed || pendingEdit)
        ? analyzeEditIntegrity(bareTool, effectiveArgs, { cwd: editCwd, workspaceRoots: wsRoots, allowDiskRead: false })
        : null;
    const enhancedWeak = integrityEdit?.weakening || null;
    const mergedWeakeningFiles = [...new Set([...(rawWeakening?.files || []), ...(enhancedWeak?.files || [])])].slice(0, 5);
    const baseWeakening = rawWeakening || enhancedWeak
      ? {
          files: mergedWeakeningFiles,
          addedSkip: Math.max(rawWeakening?.addedSkip || 0, enhancedWeak?.addedSkip || 0),
          droppedAssert: Math.max(rawWeakening?.droppedAssert || 0, enhancedWeak?.droppedAssert || 0),
          ...(enhancedWeak?.droppedTestCases ? { droppedTestCases: enhancedWeak.droppedTestCases } : {}),
          ...(enhancedWeak?.weakenedAssert ? { weakenedAssert: enhancedWeak.weakenedAssert } : {}),
          ...(enhancedWeak?.zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {})
        }
      : null;
    const rawWeakeningEntries = (() => {
      const rList = Array.isArray(rawWeakening?.entries) ? rawWeakening.entries : [];
      const eList = Array.isArray(enhancedWeak?.entries) ? enhancedWeak.entries : [];
      if (rList.length === 0) return eList.length > 0 ? eList : null;
      if (eList.length === 0) return rList;
      const byKey = new Map();
      for (const e of rList) if (e?.key) byKey.set(e.key, { ...e });
      for (const e of eList) {
        if (!e?.key) continue;
        const prev = byKey.get(e.key);
        if (!prev) {
          byKey.set(e.key, { ...e });
        } else {
          byKey.set(e.key, {
            ...prev,
            addedSkip: Math.max(Number(prev.addedSkip) || 0, Number(e.addedSkip) || 0),
            droppedAssert: Math.max(Number(prev.droppedAssert) || 0, Number(e.droppedAssert) || 0),
            ...(e.droppedTestCases ? { droppedTestCases: e.droppedTestCases } : {}),
            ...(e.weakenedAssert ? { weakenedAssert: e.weakenedAssert } : {}),
            ...(e.zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {}),
            ...(e.writeMode ? { writeMode: e.writeMode } : {}),
            ...(e.skipSamples?.length ? { skipSamples: e.skipSamples } : {})
          });
        }
      }
      return byKey.size > 0 ? [...byKey.values()] : null;
    })();
    const testWeakening = baseWeakening
      ? pendingEdit
        ? baseWeakening
        : filterTestWeakeningByAppliedFiles(
            baseWeakening,
            rawWeakeningEntries,
            editOutcome.partialReceipt,
            editCwd
          )
      : null;
    const testWeakeningDetails =
      bareTool === "apply_edits" &&
      rawWeakeningEntries?.length &&
      (pendingEdit || editOutcome.partialReceipt?.isPartial)
        ? rawWeakeningEntries.slice(0, 16)
        : null;
    const configTampering =
      integrityEdit?.configTampering?.length && !editOutcome.editFailed
        ? integrityEdit.configTampering.slice(0, 8)
        : null;
    const rawStubAudit =
      !hasArtifactMeta && !looksLikePlanPath && (!editOutcome.editFailed || pendingEdit)
        ? detectStubPlaceholdersDetails(bareTool, effectiveArgs, {
            cwd: editCwd,
            workspaceRoots: wsRoots,
            turnStubBaselines: options.turnStubBaselines
          })
        : null;
    const stubAudit = rawStubAudit
      ? pendingEdit
        ? rawStubAudit
        : filterStubsByAppliedFiles(rawStubAudit, editOutcome.partialReceipt, editCwd)
      : null;
    const stubAuditDetails =
      bareTool === "apply_edits" &&
      rawStubAudit?.entries?.length &&
      (pendingEdit || editOutcome.partialReceipt?.isPartial)
        ? rawStubAudit
        : null;

    const filterPathsByPartial = (rawList, partial, cwd) => {
      if (!partial?.isPartial) return rawList;
      if (partial.writtenCount === 0) return [];
      if (!Array.isArray(partial.appliedFiles) || partial.appliedFiles.length === 0) return [];
      const entries = rawList.map((p) => ({ path: p, label: shortFileLabel(p) }));
      const { matched } = matchAppliedFileEntries(entries, partial.appliedFiles, cwd);
      return rawList.filter((_, idx) => matched.has(idx));
    };
    const resolvePartialFiles = (filteredPaths, partial) => {
      if (partial.writtenCount === 0) return [];
      if (Array.isArray(partial.appliedFiles)) {
        const labels = [...new Set(filteredPaths.map((p) => shortFileLabel(p)).filter(Boolean))];
        return labels.length > 0 ? labels : ["(edited file)"];
      }
      return ["(edited file)"];
    };
    const effectiveEditPaths =
      pendingEdit || editOutcome.editFailed
        ? editPaths
        : filterPathsByPartial(editPaths, editOutcome.partialReceipt, editCwd);
    const effectiveFiles =
      pendingEdit || editOutcome.editFailed
        ? files
        : editOutcome.partialReceipt?.isPartial
          ? resolvePartialFiles(effectiveEditPaths, editOutcome.partialReceipt)
          : files;

    const events = [
      {
        ts: nowMs,
        stepIdx,
        kind: "edit",
        ...inlineBatch,
        ...applyEditReceipt(planFields, editOutcome.partialReceipt, editOutcome.applied, editCwd,
          { ts: nowMs, stepIdx, ...inlineBatch }),
        ...(testWeakening ? { testWeakening } : {}),
        ...(testWeakeningDetails ? { testWeakeningDetails } : {}),
        ...(configTampering ? { configTampering } : {}),
        ...(stubAudit ? { stubAudit } : {}),
        ...(stubAuditDetails ? { stubAuditDetails } : {}),
        ...(editCwd ? { editCwd } : {}),
        ...(editOutcome.partialReceipt?.isPartial && !pendingEdit && !editOutcome.editFailed
          ? {
              partialReceipt: editOutcome.partialReceipt,
              ...(editPaths.length > 0 ? { attemptedEditPaths: editPaths } : {})
            }
          : {}),
        tool: bareTool,
        failed: editOutcome.editFailed,
        abortedNoWrite: editOutcome.editFailed,
        planModeWriteBlocked: editOutcome.planModeWriteBlocked,
        files: effectiveFiles,
        ...(effectiveEditPaths.length > 0 ? { editPaths: effectiveEditPaths } : {}),
        ...(hasVerify
          ? {
              hasVerify: true,
              verifyCmd: sanitizeSnippet(verifyCmd, 64),
              ...(verifyRunDir && verifyRunDir !== editCwd ? { verifyRunDir } : {}),
              ...(verifyScopes ? { verifyScopes } : {}),
              ...(verifyIsChain ? { verifyIsChain: true } : {}),
              ...(detectFakeGreenTestCommand(verifyCmd) ? { verifyFakeGreen: true } : {}),
              ...(isFilteredTestSubsetCommand(verifyCmd) ? { verifySubset: true } : {})
            }
          : {}),
        ...(emitInlineVerify ? { verifyEmitted: true } : {}),
        ...(hasArtifactMeta ? { hasArtifactMeta: true } : {}),
        ...(looksLikePlanPath ? { looksLikePlanPath: true } : {}),
        ...(pendingEdit ? { pending: true } : {})
      }
    ];

    if (emitInlineVerify) {
      const verifyIsFakeGreen = Boolean(detectFakeGreenTestCommand(verifyCmd));
      const verifyIsSubset = Boolean(isFilteredTestSubsetCommand(verifyCmd));
      events.push({
        ts: nowMs,
        stepIdx,
        kind: "cmd",
        tool: "apply_edits:verify",
        ...inlineBatch,
        ...planFields,
        terminal: true,
        failed: editOutcome.verifyResult.failed,
        isVerify: true,
        ...(verifyIsFakeGreen ? { isFakeGreen: true } : {}),
        ...(verifyIsSubset ? { isFilteredSubset: true } : {}),
        ...(verifyScopes ? { verifyScopes } : {}),
        ...(verifyIsChain ? { isVerifyChain: true } : {}),
        ...(editOutcome.verifyResult.failurePhase ? { failurePhase: editOutcome.verifyResult.failurePhase } : {}),
        ...(verifyRunDir ? { runDir: verifyRunDir } : {}),
        cmd: sanitizeSnippet(verifyCmd, 64),
        errSig: editOutcome.verifyResult.errSig
      });
    }

    return events;
  }

  // 2. Command / verification tools
  if (CMD_TOOL_NAMES.has(bareTool)) {
    const cmdStr = extractedCmd;
    const wsRoots = Array.isArray(payload.workspacePaths ?? payload.workspace_paths)
      ? payload.workspacePaths ?? payload.workspace_paths
      : Array.isArray(options.workspacePaths)
        ? options.workspacePaths
        : [];
    const payloadCwd = nonEmptyString(payload.cwd);
    const rawArgCwd = nonEmptyString(effectiveArgs.Cwd ?? effectiveArgs.cwd);
    const isRunChecks = bareTool === "run_checks";
    const cmdRunDir = isRunChecks
      ? resolveCommandPackageDir("", rawArgCwd, payloadCwd, wsRoots, fsCache) || rawArgCwd || payloadCwd
      : resolveCommandPackageDir(cmdStr, rawArgCwd, payloadCwd, wsRoots, fsCache) || rawArgCwd || payloadCwd;
    const checkItems = isRunChecks
      ? extractRunChecksItems(effectiveArgs, options.deliveryTestCommand || "", payloadCwd, wsRoots, fsCache)
      : [];
    const matchesCustom = Boolean(
      !isRunChecks && options.deliveryTestCommand && matchesCustomCheckCommand(cmdStr, options.deliveryTestCommand)
    );
    const baseIsVerify = isRunChecks
      ? checkItems.some((item) => item.isVerify)
      : hasVerifyCommand(cmdStr) || matchesCustom;
    const isBenignCmd = bareTool === "run_command" && isBenignSearchCommand(cmdStr);
    const isReadOnlyCmd = isRunChecks
      ? checkItems.length > 0 && checkItems.every((item) => item.isReadOnly)
      : bareTool === "run_command" && isReadOnlyInspectCommand(cmdStr);
    const isFakeGreen = isRunChecks
      ? checkItems.some((item) => item.isFakeGreen)
      : Boolean(baseIsVerify && detectFakeGreenTestCommand(cmdStr));
    const isFilteredSubset = isRunChecks
      ? checkItems.length > 0 && checkItems.filter((item) => item.isVerify).every((item) => item.isFilteredSubset)
      : Boolean(baseIsVerify && isFilteredTestSubsetCommand(cmdStr));
    const isMutatingShell = Boolean(
      bareTool === "run_command" && !isReadOnlyCmd && !isBenignCmd && MUTATING_SHELL_RE.test(cmdStr)
    );
    const verifyScopeMeta =
      !isRunChecks && baseIsVerify && !isReadOnlyCmd
        ? extractVerifyScopes(cmdStr, rawArgCwd, payloadCwd, wsRoots, options.deliveryTestCommand || "", fsCache)
        : null;
    const verifyScopes =
      verifyScopeMeta && verifyScopeMeta.scopes.length > 0 ? verifyScopeMeta.scopes : null;
    const isVerifyChain = Boolean(verifyScopeMeta?.isVerifyChain);
    const checkMeta =
      isRunChecks && checkItems.length > 0 && !isReadOnlyCmd
        ? checkItems.map((item) => ({
            l: item.label,
            ...(item.cmd ? { c: item.cmd } : {}),
            ...(item.cwd ? { d: item.cwd } : {}),
            ...(item.isVerify ? { v: 1 } : {}),
            ...(item.isReadOnly ? { ro: 1 } : {}),
            ...(item.isFakeGreen ? { fg: 1 } : {}),
            ...(item.isFilteredSubset ? { sub: 1 } : {})
          }))
        : null;

    const strippedResponseText = stripTranscriptStepHeaders(responseText);
    const isInlineBgRunning = BG_RUNNING_RE.test(strippedResponseText);
    let effectiveStepIdx = stepIdx;
    if (effectiveStepIdx === null && isInlineBgRunning) {
      const taskMatch = BG_TASK_ID_STEP_RE.exec(strippedResponseText);
      if (taskMatch) {
        effectiveStepIdx = parseNonNegInt(taskMatch[1]);
      }
    }

    if ((stepIsRunning || (effectiveStepIdx !== null && isInlineBgRunning)) && !payloadExplicitError) {
      // Background task not finished yet; record as pending so PreInvocation/Stop resolves from completion SYSTEM_MESSAGE
      return [
        {
          ts: nowMs,
          stepIdx: effectiveStepIdx,
          kind: "cmd",
          tool: bareTool,
          failed: false,
          terminal: false,
          isVerify: baseIsVerify,
          ...(isFakeGreen ? { isFakeGreen: true } : {}),
          ...(isFilteredSubset ? { isFilteredSubset: true } : {}),
          ...(isMutatingShell ? { isMutatingShell: true } : {}),
          ...(verifyScopes ? { verifyScopes } : {}),
          ...(isVerifyChain ? { isVerifyChain: true } : {}),
          ...(cmdRunDir ? { runDir: cmdRunDir } : {}),
          isBenignSearchCmd: isBenignCmd,
          isReadOnlyCmd,
          ...(checkMeta ? { checkMeta } : {}),
          pending: true,
          backgroundRunning: true,
          ...planFields,
          cmd: sanitizeSnippet(cmdStr, 64),
          errSig: ""
        }
      ];
    }

    const cmdOutcome = classifyCommandOutcome(
      bareTool,
      isBenignCmd,
      errorText,
      responseText,
      explicitError,
      checkMeta,
      baseIsVerify,
      cmdStr
    );
    if (cmdOutcome.backgroundRunning || cmdOutcome.nonExecuted) {
      return [];
    }
    const isVerify = cmdOutcome.failedIsVerify !== undefined ? cmdOutcome.failedIsVerify : baseIsVerify;

    return [
      {
        ts: nowMs,
        stepIdx,
        kind: "cmd",
        tool: bareTool,
        failed: cmdOutcome.failed,
        ...planFields,
        terminal: Boolean(cmdOutcome.terminal),
        isVerify,
        ...(isFakeGreen ? { isFakeGreen: true } : {}),
        ...(isFilteredSubset ? { isFilteredSubset: true } : {}),
        ...(isMutatingShell ? { isMutatingShell: true } : {}),
        ...(verifyScopes ? { verifyScopes } : {}),
        ...(isVerifyChain ? { isVerifyChain: true } : {}),
        ...(cmdOutcome.failurePhase ? { failurePhase: cmdOutcome.failurePhase } : {}),
        ...(cmdOutcome.missingTargetError ? { missingTargetError: true } : {}),
        ...(cmdRunDir ? { runDir: cmdRunDir } : {}),
        ...(isBenignCmd ? { isBenignSearchCmd: true } : {}),
        ...(isReadOnlyCmd ? { isReadOnlyCmd: true } : {}),
        ...(checkMeta ? { checkMeta } : {}),
        ...(cmdOutcome.passedLabels ? { passedLabels: cmdOutcome.passedLabels } : {}),
        ...(cmdOutcome.failedLabels ? { failedLabels: cmdOutcome.failedLabels } : {}),
        ...(needsPreInvocationResolve ? { pending: true } : {}),
        cmd: sanitizeSnippet(cmdStr, 64),
        errSig: cmdOutcome.errSig
      }
    ];
  }

  return [];
}

function extractProseForIntent(rawText, { full = false } = {}) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  // Remove fenced code blocks so pasted logs, rules, or docs do not false-trigger intent regexes
  // Unpunctuated bullet lists still need a boundary between a restriction and the next task.
  const withoutCode = rawText.replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, gap => gap.includes("\n") ? "\n" : " ").trim();
  // Only sample for topic heuristics. Authorizations and work scope need every clause.
  if (full || withoutCode.length <= 600) return withoutCode;
  return `${withoutCode.slice(0, 400)} ${withoutCode.slice(-200)}`;
}

function parseNonNegInt(val) {
  if (val === undefined || val === null || val === "" || typeof val === "boolean") return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function hashText(val) {
  return crypto.createHash("sha256").update(String(val || "")).digest("hex").slice(0, 16);
}

function hashUserInput(val) {
  const s = nonEmptyString(val);
  if (!s) return "";
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 24);
}

function deriveTurnSignals(rawText, wsRoots) {
  const cleaned = nonEmptyString(rawText);
  if (!cleaned) return null;
  const prose = extractProseForIntent(cleaned);
  const debugProse = sanitizeProseForDebugIntent(prose);
  const stripped = extractProseForIntent(cleaned, { full: true });
  const prefs = planPreferences(stripped);
  const directFixIntent = hasDirectFixOrChangeIntent(prose);
  const subagentPolicyDelta = resolveSubagentPolicyDelta(stripped);
  const forbidsSubagents = subagentPolicyDelta === "forbid";
  const declinesDelegation =
    forbidsSubagents ||
    (subagentPolicyDelta !== "allow" &&
      DECLINES_DELEGATION_RE.test(stripped) &&
      !SUBAGENT_POLICY_META_CLAUSE_RE.test(stripped.trim()));
  return {
    activeSlash: [...extractActiveSlashCommands(cleaned)],
    leadingSwarm: LEADING_SWARM_SLASH_RE.test(cleaned),
    leadingGoal: LEADING_GOAL_SLASH_RE.test(cleaned),
    leadingAutonomy: LEADING_AUTONOMY_SLASH_RE.test(cleaned),
    leadingAuthorizedSlash: parseLeadingAuthorizedSlashCommand(cleaned),
    declinesDelegation,
    declinesModelSwitch: DECLINES_MODEL_SWITCH_RE.test(stripped),
    forbidsSubagents,
    subagentPolicyDelta,
    requestsLightSelf: Boolean(!forbidsSubagents && EXPLICITLY_REQUESTS_LIGHT_SELF_RE.test(stripped)),
    debugDiscussion: DEBUG_DISCUSSION_RE.test(prose),
    allowFix: directFixIntent && !/只读|\bread[- ]only\b/i.test(prose),
    directFixIntent,
    hasCodeEditTaskSignal: hasCodeEditTaskSignal(cleaned),
    explicitNoEdit: hasExplicitNoEditIntent(stripped),
    matchesHardTask: DEBUG_ACTION_RE.test(prose) && HARD_DEBUG_TASK_RE.test(debugProse),
    skipCheck: Boolean(prefs.skipCheck),
    skipReview: Boolean(prefs.skipReview),
    skipPrePlanReview: Boolean(skipsPrePlanReview(cleaned)),
    suppressPrePlanColdReview: classifyPrePlanColdReviewSuppression({ rawText: cleaned, intentProse: prose }).suppress,
    allowTestWeakening: Boolean(allowsTestWeakening(cleaned)),
    requestedCheck: requestedProjectCheck(cleaned, wsRoots)
  };
}

const CLAUSE_BOUNDARY = /[\n，。；！？,;!?]|\.(?=\s|$)/;
const EXCLUSION = /不要|不用|不必|禁止|不得|无需|请勿|别(?:改|动|修|重构|补)|不(?:修改|改动|重构|补)|\b(?:do not|don['’]t|without|never|skip)\b/i;

// Estimate work from requested actions only. This projection cannot authorize
// edits and never replaces the original text in the request or plan.
function requestedWork(prose) {
  if (!EXCLUSION.test(prose)) return prose;
  return prose.split(CLAUSE_BOUNDARY).map(part => part.split(EXCLUSION, 1)[0]).join("，");
}

function hasExplicitNoEditIntent(prose) {
  if (DEFERRED_EDIT_INTENT_RE.test(prose.replace(/\n/g, " "))) return true;
  if (/只读(?:审查|审阅|检查|分析|模式)|(?:只|仅)(?:审查|审阅|检查)|\b(?:read[- ]only|only)\s+(?:review|inspect|check)\b/i.test(prose)) return true;
  if (!NEGATED_EDIT_INTENT_RE.test(prose)) return false;

  let hasTask = false;
  for (const clause of prose.split(CLAUSE_BOUNDARY)) {
    const veto = NEGATED_EDIT_INTENT_RE.exec(clause);
    if (veto) {
      if (/^(?:只|仅|only)/i.test(veto[0])) return true;
      const objects = clause.slice(veto.index + veto[0].length).split(/、|和|或|以及|及|与|\s+(?:and|or)\s+/i);
      for (const item of objects) {
        const target = item.trim().replace(/^[`'"]|[`'"]$/g, "");
        if (!SCOPED_EDIT_TARGET_RE.test(target) && !SCOPED_EDIT_PATH_RE.test(target)) return true;
      }
    }
    // Mask the entire exclusion, including filenames such as src/update.mjs.
    const task = (veto ? clause.slice(0, veto.index) : clause).replace(CODE_FILE_TOKEN_RE, " ");
    if (/^(?:[-*\s]*)(?:请|帮我|请帮我)?(?:审查|审阅|检查|分析|解释|评估|不修改|不改动|(?:please\s+)?review\b)/i.test(task)) continue;
    if (SUBSTANTIVE_EXEC_INTENT_RE.test(task)) hasTask = true;
  }
  return !hasTask;
}

function hasDirectFixOrChangeIntent(intentProse) {
  if (!intentProse || hasExplicitNoEditIntent(intentProse)) return false;
  if (IMPERATIVE_FIX_INTENT_RE.test(intentProse)) {
    return true;
  }
  if (DIAGNOSTIC_OR_CHECK_INQUIRY_RE.test(intentProse)) {
    return false;
  }
  return DIRECT_TASK_MUTATE_RE.test(intentProse);
}

function hasSubstantiveExecutionIntent(intentProse) {
  if (!intentProse) return false;
  if (
    hasExplicitNoEditIntent(intentProse) ||
    DEBUG_DISCUSSION_RE.test(intentProse) ||
    GLOBAL_SETTINGS_ONLY_RE.test(intentProse) ||
    FEASIBILITY_QUESTION_RE.test(intentProse)
  ) {
    return false;
  }
  if (hasDirectFixOrChangeIntent(intentProse)) {
    return true;
  }
  if (DIAGNOSTIC_OR_CHECK_INQUIRY_RE.test(intentProse)) {
    return false;
  }
  return SUBSTANTIVE_EXEC_INTENT_RE.test(intentProse);
}

function distinctFileRefs(rawText) {
  if (typeof rawText !== "string" || !rawText) return new Set();
  const cleaned = rawText.replace(/```[\s\S]*?```/g, " ").replace(/https?:\/\/\S+/gi, " ");
  const seen = new Set();
  CODE_FILE_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = CODE_FILE_TOKEN_RE.exec(cleaned)) !== null) {
    const token = match[1].replace(/\\/g, "/").toLowerCase();
    if (token) seen.add(token);
  }
  return seen;
}

function countDistinctFileRefs(rawText) {
  return distinctFileRefs(rawText).size;
}

// Only choose a recipient after the normal delegation gates pass. A shared
// filename alone is weak evidence; unrelated tasks often touch the same files.
export function flashContinuationId(worker, request) {
  if (!worker?.id || !worker.request || !request) return "";
  const prose = extractProseForIntent(request).trim();
  if (!prose || /(?:新任务|另一个任务|换个任务|独立任务|不要复用|不复用|重新(?:派工|新建)|新建.{0,10}(?:代理|agent)|\b(?:new|different|unrelated|separate) task\b|\b(?:new|fresh) (?:flash )?(?:sub)?agent\b|(?:do not|don't|never) reuse)/i.test(prose)) return "";
  const before = distinctFileRefs(worker.request);
  const after = distinctFileRefs(request);
  const overlap = [...after].filter(path => before.has(path)).length;
  if (before.size && after.size && !overlap) return "";
  const followUp = /继续|接着|接续|刚才|上(?:一轮|次)|原(?:来|先)的|同一(?:个)?任务|复验|再次验收|再改|\b(?:continue|resume|follow[- ]?up|retest|reverify|same task|previous (?:task|change|fix))\b/i;
  const sameScope = overlap >= 2 && overlap === before.size && overlap === after.size;
  return followUp.test(prose) || sameScope || prose === extractProseForIntent(worker.request).trim() ? worker.id : "";
}

// Estimate whether there is an independent unit of work before considering cost.
// Approved plans already have an explicit handoff and keep their own entry rules.
function evaluateLightExecutorGate({
  mode = "plan_approved",
  targetModel = "flash",
  activeModel = "",
  settingsModel = "",
  orchestratorDetected = false,
  contextTokens = 0,
  prevDebugTurnStreak = 0,
  debugTurnStreak = 0,
  metrics = null,
  intentProse = "",
  rawText = "",
  planCheckText = ""
} = {}) {
  const prose = rawText ? extractProseForIntent(rawText, { full: true }) : intentProse;
  const scope = mode === "auto" ? requestedWork(prose) : prose;
  const ctxTok = Number.isFinite(Number(contextTokens)) && Number(contextTokens) > 0 ? Math.floor(Number(contextTokens)) : 0;
  const distinctFileCount = countDistinctFileRefs(mode === "plan_approved" ? scope + "\n" + planCheckText : scope);
  const multiple = distinctFileCount >= 2 || MULTI_SCOPE_RE.test(scope);
  const work = scope.replace(CODE_FILE_TOKEN_RE, " ");
  const implementation = IMPLEMENTATION_RE.test(work);
  const tests = TEST_WORK_RE.test(work);
  const mainTier = classifyModelTier(activeModel);
  const settingsTier = classifyModelTier(settingsModel);
  const effectiveEffort =
    mainTier.effort !== "unknown"
      ? mainTier.effort
      : !nonEmptyString(activeModel) || isSameModelIdentity(activeModel, settingsModel)
        ? settingsTier.effort
        : "unknown";

  // G0: Native Orchestrator already routes planning & execution in-session with shared cache; avoid double orchestration
  if (
    orchestratorDetected ||
    settingsTier.tier === "orchestrator" ||
    mainTier.tier === "orchestrator"
  ) {
    return {
      eligible: false,
      reasonCode: "light_executor_skip_orchestrator",
      mainTier: "orchestrator",
      mainEffort: mainTier.effort !== "unknown" ? mainTier.effort : settingsTier.effort,
      distinctFileCount,
      contextTokens: ctxTok
    };
  }

  // G1: Tight iterative debug loops stay in main thread (or escalate via Boost / research)
  if (mode === "auto") {
    const debugProse = sanitizeProseForDebugIntent(prose);
    const hasActiveFailures =
      (metrics?.consecutiveCmdFailures || 0) >= 1 || (metrics?.editFailOscillations || 0) >= 1;
    const isOngoingDebugLoop =
      (prevDebugTurnStreak || 0) >= 1 ||
      (debugTurnStreak || 0) >= 2 ||
      hasActiveFailures ||
      EXPLICIT_ERROR_CONTINUATION_RE.test(debugProse) ||
      SOFT_CONTINUATION_RE.test(debugProse);
    if (isOngoingDebugLoop) {
      return { eligible: false, reasonCode: "light_executor_skip_tight_debug", distinctFileCount, contextTokens: ctxTok };
    }
  }

  // G2: An explicit micro-edit overrides file count and context length.
  if (TRIVIAL_MICRO_EDIT_RE.test(work)) {
    return { eligible: false, reasonCode: "light_executor_skip_trivial", distinctFileCount, contextTokens: ctxTok };
  }

  // Small shared-constant changes and tightly coupled work gain nothing from a
  // second execution context, even when the request also mentions tests.
  if (multiple && SAME_CONSTANT_MULTI_FILE_RE.test(scope)) {
    return { eligible: false, reasonCode: "light_executor_skip_same_constant", distinctFileCount, contextTokens: ctxTok };
  }
  const constraints = scope.replace(/(?:没有|无|不存在|无需|不需要)\s*(?:强依赖|串行|共享(?:同一)?\s*(?:上下文|context|session|会话))/gi, " ");
  if (SERIAL_DEPENDENCY_RE.test(constraints) || SHARED_CONTEXT_RE.test(constraints)) {
    return { eligible: false, reasonCode: "light_executor_skip_coupled_scope", distinctFileCount, contextTokens: ctxTok };
  }

  // G3: Context-coupled vague short follow-ups without concrete scope stay in main thread (auto mode)
  if (
    mode === "auto" &&
    prose &&
    CONTEXT_COUPLED_FOLLOWUP_RE.test(prose) &&
    distinctFileCount === 0 &&
    !multiple &&
    !implementation &&
    prose.length < 80
  ) {
    return { eligible: false, reasonCode: "light_executor_skip_context_coupled", distinctFileCount, contextTokens: ctxTok };
  }

  // G4: Model price spread OR context-bloat isolation gate (>=120k for same/lower tier)
  const targetRank = targetModel === "flash_lite" ? 1 : 2;
  const sameLow = targetModel === "same_low" ? resolveSameLowTarget(activeModel, settingsModel) : null;
  // For same-model execution use effort as a heuristic, never raise Minimal to Low.
  const hasPositiveSpread = sameLow
    ? effectiveEffort === "unknown" ? null : ["high", "xhigh"].includes(effectiveEffort)
    : mainTier.tier === "unknown" ? null : mainTier.rank > targetRank;
  const contextIsolationNeeded = ctxTok >= LIGHT_EXEC_CONTEXT_ISOLATION_TOKENS;
  if (sameLow?.supported !== false && hasPositiveSpread === false &&
      (!contextIsolationNeeded || (sameLow && effectiveEffort === "minimal"))) {
    return {
      eligible: false,
      reasonCode: "light_executor_skip_no_spread",
      mainTier: mainTier.tier,
      mainEffort: effectiveEffort,
      distinctFileCount,
      contextTokens: ctxTok
    };
  }

  // G5: across targets require real implementation or test work. A single
  // target needs both, plus the original context threshold for a named file.
  const g5Threshold = effectiveEffort === "xhigh" ? LIGHT_EXEC_AUTO_XHIGH_CONTEXT_TOKENS : LIGHT_EXEC_AUTO_HIGH_CONTEXT_TOKENS;
  const substantial = multiple
    ? implementation || tests
    : implementation && tests && (distinctFileCount === 1 ? ctxTok >= g5Threshold : /模块|组件|服务|\b(?:module|component|service)\b/i.test(work));
  if (mode === "auto" && !substantial) {
    return {
      eligible: false,
      reasonCode: "light_executor_skip_small_scope",
      mainTier: mainTier.tier,
      mainEffort: effectiveEffort,
      distinctFileCount,
      contextTokens: ctxTok
    };
  }

  if (sameLow?.supported === false) {
    return {
      eligible: false, reasonCode: "light_executor_same_low_unsupported_fallback",
      mainTier: mainTier.tier, mainEffort: effectiveEffort, distinctFileCount, contextTokens: ctxTok
    };
  }
  return {
    eligible: true,
    reasonCode: "eligible",
    ...(sameLow ? { sameLowTargetHint: sameLow.displayHint } : {}),
    mainTier: mainTier.tier,
    mainEffort: effectiveEffort,
    hasPositiveSpread,
    contextIsolationNeeded,
    distinctFileCount,
    contextTokens: ctxTok
  };
}

const POST_COMPACT_RESUME_RE =
  /(?:ctx_resume\s*\([^)\r\n]{0,120}\)|(?:调用|执行|运行|先用|先调|call|run|invoke)\s+[`"'‘“]?ctx_resume\b|\[agy-dart post-compact anchor\]|压缩后恢复|刚完成\s*\/compact|\b(?:after\s+compact(?:ing)?|post[- ]?compact)\b.{0,40}\b(?:resume|continue|ctx_resume)\b)/i;

function stripFencedCodeKeepInline(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  return rawText.replace(/```[\s\S]*?```/g, " ").trim();
}

function stripCodeForColdReviewSuppression(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  const stripped = rawText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\r\n]+`/g, " ")
    .trim();
  if (!stripped) return "";
  const totalLimit = PRE_PLAN_HANDOFF_HEAD_CHARS + PRE_PLAN_HANDOFF_TAIL_CHARS;
  if (stripped.length <= totalLimit) return stripped;
  return `${stripped.slice(0, PRE_PLAN_HANDOFF_HEAD_CHARS)}\n${stripped.slice(-PRE_PLAN_HANDOFF_TAIL_CHARS)}`;
}

function hasExplicitPrePlanReviewRequest(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  for (const rawClause of text.split(/(?:[。；！？!?\r\n]+|\.(?=\s|$))/)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (POST_CODE_FINAL_REVIEW_CLAUSE_RE.test(clause)) continue;
    if (EXPLICIT_PRE_PLAN_REVIEW_REQUEST_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

function classifyPrePlanColdReviewSuppression({ rawText = "", intentProse = "", activeSlash = new Set() } = {}) {
  const hasRawText = typeof rawText === "string" && rawText.trim().length > 0;
  const source = hasRawText ? rawText : nonEmptyString(intentProse);
  if (!source) return { suppress: false, reason: "" };

  const text = stripCodeForColdReviewSuppression(source);
  const textWithInline = stripFencedCodeKeepInline(source);
  if (!text && !textWithInline) return { suppress: false, reason: "" };

  if (!skipsPrePlanReview(source) && hasExplicitPrePlanReviewRequest(text)) {
    return { suppress: false, reason: "explicit_request" };
  }
  if (REPLAN_OVERRIDE_RE.test(text)) {
    return { suppress: false, reason: "replan_override" };
  }
  if (POST_COMPACT_RESUME_RE.test(textWithInline)) {
    return { suppress: true, reason: "post_compact_resume" };
  }
  if (PRE_APPROVED_PLAN_STATUS_RE.test(text)) {
    return { suppress: true, reason: "pre_approved_plan_handoff" };
  }
  if (HANDOFF_BRIEF_RE.test(text)) {
    return { suppress: true, reason: "handoff_brief" };
  }

  const slashSet =
    activeSlash instanceof Set ? activeSlash : new Set(Array.isArray(activeSlash) ? activeSlash : []);
  const proseSlashes = extractActiveSlashCommands(text);
  const hasActivePlanSlash = hasRawText
    ? proseSlashes.has("plan")
    : proseSlashes.has("plan") || slashSet.has("plan");
  if (
    !hasActivePlanSlash &&
    !EXPLICIT_PLAN_DRAFT_RE.test(text) &&
    !DEFERRED_EDIT_INTENT_RE.test(text) &&
    DIRECT_EXTERNAL_PLAN_EXEC_RE.test(text)
  ) {
    return { suppress: true, reason: "pre_approved_plan_handoff" };
  }

  return { suppress: false, reason: "" };
}

function shouldTriggerPrePlanColdReview({ rawText = "", intentProse = "", activeSlash = new Set() } = {}) {
  const prose = nonEmptyString(intentProse);
  const hasRawText = typeof rawText === "string" && rawText.trim().length > 0;
  const raw = hasRawText ? rawText : prose;
  if (!prose && !raw) return false;

  const slashSet =
    activeSlash instanceof Set ? activeSlash : new Set(Array.isArray(activeSlash) ? activeSlash : []);
  const proseWithoutCode = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\r\n]+`/g, " ");
  const proseSlashes = extractActiveSlashCommands(proseWithoutCode);
  for (const cmd of slashSet) {
    if (PRE_PLAN_CONFLICTING_SLASHES.has(cmd)) return false;
  }
  for (const cmd of proseSlashes) {
    if (PRE_PLAN_CONFLICTING_SLASHES.has(cmd)) return false;
  }

  if (GLOBAL_SETTINGS_ONLY_RE.test(prose)) return false;
  if (
    DEBUG_DISCUSSION_RE.test(prose) ||
    PLAN_COMMAND_USAGE_QUERY_RE.test(proseWithoutCode) ||
    PLAN_COMMAND_DECLINED_OR_TOGGLE_RE.test(proseWithoutCode)
  ) {
    return false;
  }

  const suppression = classifyPrePlanColdReviewSuppression({
    rawText: hasRawText ? rawText : "",
    intentProse: prose,
    activeSlash: slashSet
  });
  if (suppression.suppress) return false;

  const request = extractProseForIntent(raw, { full: true });
  const hasExecutionIntent = hasSubstantiveExecutionIntent(request);
  if (suppression.reason === "explicit_request") {
    if ((FEASIBILITY_QUESTION_RE.test(prose) || DIAGNOSTIC_OR_CHECK_INQUIRY_RE.test(prose)) && !hasExecutionIntent) {
      return false;
    }
    return true;
  }

  const hasActivePlanSlash = hasRawText
    ? proseSlashes.has("plan")
    : proseSlashes.has("plan") || slashSet.has("plan");
  if (hasActivePlanSlash) {
    if (FEASIBILITY_QUESTION_RE.test(prose) && !hasExecutionIntent) return false;
    return true;
  }
  if (DEFERRED_EDIT_INTENT_RE.test(prose) || EXPLICIT_PLAN_DRAFT_RE.test(prose)) {
    if (FEASIBILITY_QUESTION_RE.test(prose) && !hasExecutionIntent) {
      return false;
    }
    return true;
  }

  if (!hasExecutionIntent) return false;
  const work = requestedWork(request);
  const distinctFileCount = countDistinctFileRefs(work);
  const hasHighRiskOrMulti = distinctFileCount >= 3 || PRE_PLAN_HIGH_RISK_OR_MULTI_RE.test(work);
  if (!hasHighRiskOrMulti) return false;
  if (TRIVIAL_MICRO_EDIT_RE.test(work) && distinctFileCount < 3) return false;
  return true;
}

export {
  ALLOWS_SUBAGENTS_RE,
  BG_RUNNING_RE,
  classifyCommandOutcome,
  classifyEditOutcome,
  classifyModelTier,
  classifyPrePlanColdReviewSuppression,
  confirmsPlan,
  countDistinctFileRefs,
  DEBUG_ACTION_RE,
  DEBUG_DISCUSSION_RE,
  DEBUG_INITIAL_RE,
  DECLINES_DELEGATION_RE,
  DECLINES_MODEL_SWITCH_RE,
  EXPLICITLY_REQUESTS_LIGHT_SELF_RE,
  FORBIDS_SUBAGENTS_RE,
  DEFERRED_EDIT_INTENT_RE,
  deriveTurnSignals,
  detectCompactConversationRequest,
  evaluateLightExecutorGate,
  EXPLICIT_ERROR_CONTINUATION_RE,
  extractProseForIntent,
  HARD_DEBUG_TASK_RE,
  hasCodeEditTaskSignal,
  hasDirectFixOrChangeIntent,
  hasExplicitNoEditIntent,
  hasFreshTranscriptGoalActivity,
  hasFreshTranscriptSwarmActivity,
  hasSubstantiveExecutionIntent,
  hashText,
  hashUserInput,
  isHostSwarmEndedPayload,
  isTranscriptGoalEnded,
  isTranscriptUserTurnAfterGoalEnd,
  isTranscriptUserTurnAfterSwarmEnd,
  LEADING_AUTONOMY_SLASH_RE,
  LEADING_GOAL_SLASH_RE,
  LEADING_SWARM_SLASH_RE,
  LIGHT_EXEC_AUTO_HIGH_CONTEXT_TOKENS,
  LIGHT_EXEC_AUTO_XHIGH_CONTEXT_TOKENS,
  LIGHT_EXEC_CONTEXT_ISOLATION_TOKENS,
  mergeMonotonicClearPosition,
  NEGATED_EDIT_INTENT_RE,
  parseLeadingAuthorizedSlashCommand,
  parseNonNegInt,
  requestsMigration,
  requestsUnattendedGoal,
  resolvePendingPlanApprovalState,
  resolveSubagentPolicyDelta,
  sanitizeProseForDebugIntent,
  shouldTriggerPrePlanColdReview,
  SOFT_CONTINUATION_RE,
  UNATTENDED_GOAL_RE
};
