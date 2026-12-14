/**
 * The canonical request-header form, owned by this plugin.
 *
 * dsh 0.3.0 owns this normalization in `@deepseek-ai/dsh-session-store`. It is six
 * lines of pure normalization with no harness state behind it, so the plugin keeps
 * its own copy rather than taking a dependency on that package: one implementation,
 * no resolution to guess, and nothing that moves again when the session layer does.
 *
 * It must stay behaviourally identical, because the token meter canonicalises the
 * header it is handed before comparing it with the anchor it recorded. A header
 * that canonicalises differently would silently stop matching.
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
		...(header.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {})
	};
}
