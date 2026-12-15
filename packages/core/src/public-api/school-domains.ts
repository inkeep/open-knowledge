const EDUCATION_DOMAIN = /(?:^|\.)edu$|\.(?:ac|edu|k12|sch)\.[a-z]{2}$|\.k12\.[a-z]{2}\.us$/;

export function isEducationDomain(domain: string): boolean {
  return EDUCATION_DOMAIN.test(domain.toLowerCase());
}
