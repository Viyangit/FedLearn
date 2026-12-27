/**
 * Startup cleanup for `.cursor/rules/fedlearn.generated.mdc`.
 *
 * Older FedLearn versions wrote example sentences, phrases and conversation-pattern hints into
 * that file. Cursor keeps applying the file until it is rewritten, so startup removes those
 * sections when sharing is off or the file still uses the old wording format.
 */
export declare const GENERATED_RULE_RELATIVE = ".cursor/rules/fedlearn.generated.mdc";
export declare function wordingSectionIsOldFormat(markdown: string): boolean;
/**
 * If the generated rule exists and sharing is off, or the wording section uses the old format,
 * rewrite those sections. Returns true when the file changed.
 */
export declare function reconcileGeneratedWordingRules(workspaceRoot: string, userId: string): Promise<boolean>;
