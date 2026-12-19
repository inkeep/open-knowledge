export const OPERATION_ACTION_TABLE = {
  'workspaces.billing.openCheckout': {
    resource: 'workspace',
    action: 'manageBilling',
  },
  'workspaces.billing.openPortal': {
    resource: 'workspace',
    action: 'manageBilling',
  },
  'workspaces.trial.update': {
    resource: 'workspace',
    action: 'manageBilling',
  },
  'workspaces.update': {
    resource: 'workspace',
    action: 'update',
  },
  'workspaces.delete': {
    resource: 'workspace',
    action: 'delete',
  },
  'workspaces.companyDomains.approve': {
    resource: 'workspace',
    action: 'manageCompanyDomains',
  },
  'workspaces.companyDomains.remove': {
    resource: 'workspace',
    action: 'manageCompanyDomains',
  },
  'brains.create': {
    resource: 'workspace',
    action: 'createBrains',
  },
  'brains.comments.create': {
    resource: 'document',
    action: 'comment',
  },
  'brains.comments.update': {
    resource: 'document',
    action: 'comment',
  },
  'brains.comments.delete': {
    resource: 'document',
    action: 'comment',
  },
  'brains.comments.messages.create': {
    resource: 'document',
    action: 'comment',
  },
  'brains.comments.messages.update': {
    resource: 'document',
    action: 'comment',
  },
  'brains.comments.messages.delete': {
    resource: 'document',
    action: 'comment',
  },
  'brains.documents.access.add': {
    resource: 'document',
    action: 'share',
  },
  'brains.documents.access.update': {
    resource: 'document',
    action: 'share',
  },
  'brains.documents.content.write': {
    resource: 'document',
    action: 'edit',
  },
  'brains.documents.content.findReplace': {
    resource: 'document',
    action: 'edit',
  },
  'brains.documents.content.frontmatter.patch': {
    resource: 'document',
    action: 'edit',
  },
  'brains.documents.undo': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.documents.move': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.documents.delete': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.documents.versions.restore': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folders.create': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folders.move': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folders.delete': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.symlinks.delete': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.skills.update': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.skills.delete': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.skills.rename': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.skills.moveToAgents': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.skills.resolveFork': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.assetLinks.rewrite': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.assetLinks.remove': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.assets.move': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.assets.delete': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.trash.restore': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.trash.delete': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.trash.empty': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.bindings.register': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.bindings.replace': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.register': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.stage': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.pages.add': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.finalize': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.seal': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.acknowledge': {
    resource: 'brain',
    action: 'edit',
  },
  'brains.folderSync.batches.execute': {
    resource: 'brain',
    action: 'edit',
  },
} as const;
