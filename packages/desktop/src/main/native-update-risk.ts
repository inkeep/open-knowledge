export function createNativeUpdateRisk(platform: NodeJS.Platform) {
  let pending = false;
  return {
    nativeDownload() {
      if (platform === 'darwin') pending = true;
    },
    mayInstall: () => pending,
  };
}
