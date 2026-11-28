jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Icon' }));
jest.mock('expo-crypto', () => ({ randomUUID: jest.fn(() => `test-${Math.random()}`) }));
jest.mock('../src/notifications', () => ({ schedule: jest.fn(async () => false), cancel: jest.fn(async () => {}) }));
// jest-expo's window has no confirm; the app calls window.confirm on web,
// and jest.spyOn(window, 'confirm') needs the property to exist first.
if (typeof window !== 'undefined' && typeof window.confirm !== 'function') {
  window.confirm = () => true;
}
