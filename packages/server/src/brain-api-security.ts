export type BrainApiSecurityRequirement = Record<string, string[]>;

export const brainApiSecurityRequirements: BrainApiSecurityRequirement[] = [
  { ProjectBearer: [] },
  { ProjectSession: [] },
];

export const brainApiSecuritySchemes = {
  ProjectBearer: {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'On Cloud, use a `/v1` access token from any app. The user must have access to the selected brain. This API rejects `/mcp` tokens. A local server accepts requests from this machine under its ingress rules without a credential.',
  },
  ProjectSession: {
    type: 'apiKey',
    in: 'cookie',
    name: '__Secure-ok-okcloud.session_token',
    description:
      'The web app’s account session cookie. Current access to the selected brain is required. Local HTTP development omits the __Secure- prefix.',
  },
} as const;
