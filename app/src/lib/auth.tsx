import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { browserLocalPersistence, browserSessionPersistence, onAuthStateChanged, setPersistence, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { Platform } from 'react-native';
import { doc, onSnapshot } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { auth, db, functions } from './firebase';
import { registerForPush } from './push';
import type { UserProfile } from './types';

interface AuthState {
  loading: boolean;
  profile: UserProfile | null;
  signIn: (email: string, password: string, remember?: boolean) => Promise<void>;
  signOutUser: () => Promise<void>;
}

const Ctx = createContext<AuthState>({
  loading: true,
  profile: null,
  signIn: async () => {},
  signOutUser: async () => {},
});

export const useAuth = () => useContext(Ctx);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<UserProfile | null>(null);

  useEffect(() => {
    let unsubProfile: (() => void) | undefined;
    const unsubAuth = onAuthStateChanged(auth, (user) => {
      unsubProfile?.();
      if (!user) {
        setProfile(null);
        setLoading(false);
        return;
      }
      // The role lives in Firestore (users/{uid}), written only by admins.
      unsubProfile = onSnapshot(
        doc(db, 'users', user.uid),
        (snap) => {
          const data = snap.data();
          setProfile(data && data.active !== false ? ({ ...data, uid: user.uid } as UserProfile) : null);
          // Make sure the sign-in token carries the current role so file uploads work without a database lookup.
          if (data && data.active !== false) {
            user.getIdTokenResult().then(async (t) => {
              if (t.claims.role !== data.role || t.claims.active !== (data.active === true)) {
                await httpsCallable(functions, 'refreshClaims')();
                await user.getIdToken(true);
              }
            }).catch(() => {});
          }
          setLoading(false);
        },
        () => {
          setProfile(null);
          setLoading(false);
        },
      );
    });
    return () => {
      unsubProfile?.();
      unsubAuth();
    };
  }, []);

  const uid = profile?.uid;
  useEffect(() => {
    if (uid) registerForPush(uid);
  }, [uid]);

  const value: AuthState = {
    loading,
    profile,
    signIn: async (email, password, remember = true) => {
      // "Remember me" off = sign out when the browser closes (web only; phones always stay signed in).
      if (Platform.OS === 'web') await setPersistence(auth, remember ? browserLocalPersistence : browserSessionPersistence);
      await signInWithEmailAndPassword(auth, email.trim(), password);
    },
    signOutUser: () => signOut(auth),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
