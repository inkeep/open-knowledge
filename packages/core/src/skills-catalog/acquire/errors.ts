export class SkillFetchError extends Error {}
export class WebsiteSkillPolicyError extends SkillFetchError {}

export class SkillRegistryUnreachableError extends SkillFetchError {}

export class GitFetchFailedError extends SkillFetchError {}

export class SkillSubpathNotFoundError extends SkillFetchError {}

export class SkillNotFoundError extends SkillFetchError {}

export class MalformedSkillSourceError extends SkillFetchError {
  constructor() {
    super('The listing URL in source has a malformed percent-encoded character.');
  }
}
