'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import type {
  CartOutput,
  CoordinateSource,
  DietType,
  PreferredLanguage,
  PreviewOrderOutput,
} from '@twiggy/shared';
import { apiFetch, getStoredToken, setStoredToken } from '@/lib/api';

export interface AuthUser {
  id: string;
  email: string;
  isEvalUser: boolean;
}

export interface AuthProfile {
  userId: string;
  name: string;
  address: string | null;
  city: string;
  latitude: number;
  longitude: number;
  coordinateSource?: CoordinateSource;
  etaAccuracy?: 'approximate_city_centre' | 'custom_coordinates' | 'geocoded_address';
  diet: DietType;
  allergens: string[];
  defaultBudget: number | null;
  isCityCentreFallback: boolean;
  preferredLanguage: PreferredLanguage;
  memoryOptOut: boolean;
  enableContextualRecommendations: boolean;
  enableWeatherRecommendations: boolean;
}

interface AuthContextValue {
  loading: boolean;
  token: string | null;
  user: AuthUser | null;
  profile: AuthProfile | null;
  cart: CartOutput | null;
  pendingConfirmation: PreviewOrderOutput | null;
  refreshSession: () => Promise<void>;
  refreshCart: () => Promise<void>;
  loginWithToken: (token: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [profile, setProfile] = useState<AuthProfile | null>(null);
  const [cart, setCart] = useState<CartOutput | null>(null);
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PreviewOrderOutput | null>(null);

  const refreshCart = useCallback(async () => {
    const activeToken = getStoredToken();
    if (!activeToken) {
      setCart(null);
      setPendingConfirmation(null);
      return;
    }
    try {
      const data = await apiFetch<{
        cart: CartOutput;
        pendingConfirmation: PreviewOrderOutput | null;
      }>('/api/cart');
      setCart(data.cart);
      setPendingConfirmation(data.pendingConfirmation);
    } catch {
      // Ignore transient cart fetch errors
    }
  }, []);

  const refreshSession = useCallback(async () => {
    const activeToken = getStoredToken();
    setToken(activeToken);
    if (!activeToken) {
      setUser(null);
      setProfile(null);
      setCart(null);
      setPendingConfirmation(null);
      setLoading(false);
      return;
    }
    try {
      const data = await apiFetch<{ user: AuthUser; profile: AuthProfile }>(
        '/api/auth/me',
      );
      setUser(data.user);
      setProfile(data.profile);
      await refreshCart();
    } catch {
      setStoredToken(null);
      setToken(null);
      setUser(null);
      setProfile(null);
      setCart(null);
      setPendingConfirmation(null);
    } finally {
      setLoading(false);
    }
  }, [refreshCart]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const loginWithToken = useCallback(
    async (newToken: string) => {
      setStoredToken(newToken);
      setLoading(true);
      await refreshSession();
    },
    [refreshSession],
  );

  const logout = useCallback(async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Still clear local session if token already expired
    }
    setStoredToken(null);
    setToken(null);
    setUser(null);
    setProfile(null);
    setCart(null);
    setPendingConfirmation(null);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        loading,
        token,
        user,
        profile,
        cart,
        pendingConfirmation,
        refreshSession,
        refreshCart,
        loginWithToken,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
