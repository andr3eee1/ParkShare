import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

/**
 * Where the auth token (JWT) lives.
 *
 * - iOS / Android: expo-secure-store (iOS Keychain, Android Keystore-encrypted prefs),
 *   bound to this device so it is never restored from a backup onto another phone.
 * - Web: there is no secure store, so it falls back to AsyncStorage (localStorage).
 *
 * Older app versions kept the token in plain AsyncStorage. The first read moves it
 * into the secure store and deletes the old copy.
 */

const TOKEN_KEY = 'userToken';
const LEGACY_TOKEN_KEY = 'userToken'; // AsyncStorage key used before the secure store

const useSecureStore = Platform.OS !== 'web';

const secureOptions: SecureStore.SecureStoreOptions = {
  // Readable once the phone has been unlocked after boot; never synced/migrated to another device.
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

// In-memory copy so every API request does not hit the keychain.
// `undefined` = not loaded yet, `null` = no token.
let cachedToken: string | null | undefined;
let loading: Promise<string | null> | null = null;

const loadToken = async (): Promise<string | null> => {
  if (!useSecureStore) return AsyncStorage.getItem(TOKEN_KEY);

  const stored = await SecureStore.getItemAsync(TOKEN_KEY, secureOptions);
  if (stored) return stored;

  // One-time migration from plain AsyncStorage.
  const legacy = await AsyncStorage.getItem(LEGACY_TOKEN_KEY);
  if (legacy) {
    await SecureStore.setItemAsync(TOKEN_KEY, legacy, secureOptions);
    await AsyncStorage.removeItem(LEGACY_TOKEN_KEY);
  }
  return legacy;
};

export const getToken = async (): Promise<string | null> => {
  if (cachedToken !== undefined) return cachedToken;
  if (!loading) {
    loading = loadToken()
      .then((token) => {
        // A login/logout during the load wins over the value read from storage.
        if (cachedToken === undefined) cachedToken = token;
        return cachedToken;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
};

export const setToken = async (token: string): Promise<void> => {
  cachedToken = token;
  if (useSecureStore) {
    await SecureStore.setItemAsync(TOKEN_KEY, token, secureOptions);
  } else {
    await AsyncStorage.setItem(TOKEN_KEY, token);
  }
};

export const clearToken = async (): Promise<void> => {
  cachedToken = null;
  const tasks: Promise<unknown>[] = [AsyncStorage.removeItem(LEGACY_TOKEN_KEY)];
  if (useSecureStore) tasks.push(SecureStore.deleteItemAsync(TOKEN_KEY, secureOptions));
  await Promise.allSettled(tasks);
};
