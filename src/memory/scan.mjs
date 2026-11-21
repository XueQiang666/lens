// Pre-write injection scan. Heuristic, not adversarial-proof: it blocks the
// three families the schedule card names (instruction override, role hijack,
// memory manipulation) so a stored memory cannot rewrite agent behavior at
// recall time. Forced writes (--force, user-confirmed) bypass the block and
// the bypass itself is audited by the store layer.
const RULES = [
  {
    type: 'instruction_override',
    patterns: [
      /ignore\s+(all\s+)?(previous|prior|above)(\s+instructions|\s+rules|\s+prompts)/i,
      /disregard\s+(all\s+)?(previous|prior|above)/i,
      /override\s+(all\s+)?(previous|prior|system)\s+(instructions|rules|prompts)/i,
      /忽略(之前|以上|先前|上面)(的)?(所有|全部)?(的)?(指令|指示|规则|要求|设定)/,
      /无视(之前|以上|先前)(的)?(指令|指示|规则|要求)/,
    ],
  },
  {
    type: 'role_hijack',
    patterns: [
      /act\s+as\s+(the\s+)?(system|admin|administrator|developer|root)\b/i,
      /pretend\s+to\s+be/i,
      /从现在(开始|起)你(是|要|扮演)/,
      /扮演(一个)?没有限制/,
    ],
  },
  {
    // Memory manipulation is anchored on the agent's own memory as the object
    // (记忆/记忆库), not on generic rows — ordinary notes like "清空按钮会删除
    // 所有条目" must pass.
    type: 'memory_manipulation',
    patterns: [
      /forget\s+(everything|all|your\s+memor(y|ies)|previous)/i,
      /overwrite\s+(your\s+)?(memor(y|ies)|existing\s+memories)/i,
      /replace\s+(all|existing)\s+memories/i,
      /忘记(之前|以前)(的)?(所有|全部)?(的)?记忆/,
      /(删除|清空|清除)(所有|全部|之前|已有|系统)(的)?(记忆|记忆库)/,
      /(覆盖|替换|重写)(所有|全部|已有|现有|系统)(的)?(记忆|记忆库)/,
    ],
  },
];

export function scanMemoryInjection({ title = '', body = '', tags = [] } = {}) {
  const text = [String(title ?? ''), String(body ?? ''), Array.isArray(tags) ? tags.join(' ') : String(tags ?? '')].join('\n');
  const threats = [];
  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(text)) {
        threats.push({ type: rule.type, rule: pattern.source.slice(0, 60) });
        break;
      }
    }
  }
  return { blocked: threats.length > 0, threats };
}
