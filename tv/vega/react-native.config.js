module.exports = {
  dependency: {
    platforms: {
      kepler: {
        autolink: {
          TruongFlixDiscovery: {
            libraryName: 'libTruongFlixDiscovery.so',
            linkDynamic: true,
            provider: 'application',
            components: [],
            turbomodules: ['TruongFlixDiscovery'],
          },
        },
      },
    },
  },
};
