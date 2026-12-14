/**
 * The canonical request-header form, owned by this plugin.
 *
 * dsh kept this normalization in `@deepseek-ai/dsh-session` up to 0.2.x and moved
 * it to `@deepseek-ai/dsh-session-store` in 0.3.0, removing the old export — so a
 * static import from either module breaks on the other line. The function is six
 * lines of pure normalization with no harness state behind it (identical in both
 * packages), so it lives here instead: one implementation, no resolution to guess.
 *
 * It must stay behaviourally identical, because the token meter canonicalises the
 * header it is handed before comparing it with the anchor it recorded. A header
 * that canonicalises differently would silently stop matching — which is also why
 * the legacy `system` field is preserved: 0.1.2 kept the system prompt on the
 * header and canonicalised it in place, while 0.1.5+ moved it onto the surface and
 * dropped the field. Keeping it only when it is present is the union of the two,
 * and no 0.1.5+ header carries it.
 *
 * @module dsh-command-context-trim/request-header
 */

/**
 * Normalize a request header to canonical form.
 *
 * An empty tool list becomes an absent field, and `adapterDefaults` survives only
 * while it carries one of the two flags that change how a request is built. The
 * input is not mutated.
 *
 * @param header - the header to normalize.
 * @returns the canonical header.
 */
export function canonicalHeader(header) {
	const adapterDefaults = header.adapterDefaults;
	return {
		config: header.config,
		...(adapterDefaults?.reasoningEffort === true || adapterDefaults?.maxTokens === true ? { adapterDefaults } : {}),
		...(header.system !== undefined && header.system.length > 0 ? { system: header.system } : {}),
		...(header.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {})
	};
}
