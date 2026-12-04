const { withGradleProperties } = require('expo/config-plugins');

// @react-native-async-storage on Android caps the WHOLE app's storage at
// 6 MB by default (its android/config.gradle, getDatabaseSize) -- one shared
// SQLite file holding the offline check-in queue alongside every cache (My
// Schedule's per-employee 12-month history, every employee's current-month
// snapshot, the Connection Log, the PIN directory). Once that's full, every
// write throws, including enqueueCheckin -- so offline taps would start
// failing with "could not save" on a tablet with ~90 GB actually free. The
// schedule caches alone can approach 6 MB on a ~60-person roster, so the
// default was a real risk to the zero-data-loss rule, not a theoretical
// one. The size itself lives in app.config.ts (extra.asyncStorageSizeMB) so
// AdminScreen's storage line reads the same number; 50 MB is still a
// rounding error on the Kiosk tablet's storage.
function withAsyncStorageSize(config) {
  const SIZE_MB = String(config.extra?.asyncStorageSizeMB ?? 50);
  return withGradleProperties(config, (config) => {
    const props = config.modResults.filter(
      (item) => !(item.type === 'property' && item.key === 'AsyncStorage_db_size_in_MB')
    );
    props.push({ type: 'property', key: 'AsyncStorage_db_size_in_MB', value: SIZE_MB });
    config.modResults = props;
    return config;
  });
}

module.exports = withAsyncStorageSize;
