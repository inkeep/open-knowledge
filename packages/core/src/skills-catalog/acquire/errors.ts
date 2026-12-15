export class SkillFetchError extends Error {}
export class WebsiteSkillPolicyError extends SkillFetchError {}

export class SkillRegistryUnreachableError extends SkillFetchError {}

export class SkillSubpathNotFoundError extends SkillFetchError {}

export class SkillNotFoundError extends SkillFetchError {}
