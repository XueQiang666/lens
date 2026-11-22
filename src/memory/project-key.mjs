// 记忆域的项目键口径：入库与过滤统一走 normalizeProjectKey（与用量域同一
// 单一来源），否则 SessionStart hook 传来的原始路径（$PWD / ZCODE_PROJECT_DIR，
// 各编辑器斜杠风格不一）与 MCP 侧随手传的短名会对不上同一个 project_key。
// Windows 反斜杠先翻成正斜杠再归一；归一不出键（空、日期型目录名）时返回 null，
// 调用方按"无项目过滤"处理。
import { normalizeProjectKey } from '../report/project-key.mjs';

export function memoryProjectKey(key) {
  if (key === undefined || key === null) return null;
  const text = String(key).trim();
  if (text === '') return null;
  return normalizeProjectKey(text.replace(/\\/g, '/'), null);
}
