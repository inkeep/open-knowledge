import type { z } from 'zod';

export function validationProblemOptions(error: z.ZodError): {
  detail: string;
  extensions?: { contentControlAdmission: true };
} {
  const contentControlAdmission = error.issues.some(
    (issue) => issue.code === 'custom' && issue.params?.contentControlAdmission === true,
  );
  const issues = error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  return {
    detail: contentControlAdmission
      ? `${issues}\nOffsets count the full submitted field after caller composition, including any frontmatter.`
      : issues,
    ...(contentControlAdmission ? { extensions: { contentControlAdmission: true as const } } : {}),
  };
}
