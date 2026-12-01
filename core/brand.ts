// Brand template rendering (DESIGN.md §2.2).
// Welcome text, menu copy, placeholder copy and AI system prompts are
// templates with {{placeholders}}; shop identity lives in settings /
// brand.json, never in code. Missing placeholders never crash: the
// placeholder is left in place so the gap is visible instead of
// silently rendering an empty string.

export type TemplateVars = Readonly<Record<string, string>>;

/** Replaces {{key}} placeholders. Unknown keys are left untouched. */
export function renderTemplate(template: string, vars: TemplateVars): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (match, key: string) => {
    const value = vars[key];
    return value === undefined ? match : value;
  });
}

/** Returns the placeholder names a template uses, in first-seen order. */
export function templatePlaceholders(template: string): string[] {
  const seen: string[] = [];
  for (const match of template.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)) {
    const key = match[1];
    if (key && !seen.includes(key)) seen.push(key);
  }
  return seen;
}

/** Renders the AI system-prompt template with brand name + menu text. */
export function renderSystemPrompt(
  template: string,
  brandName: string,
  menuText: string,
): string {
  return renderTemplate(template, { brand_name: brandName, menu: menuText });
}
