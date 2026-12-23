# App móvil

ClusterAG está migrando a Expo (`apps/expo`) para compartir código entre web, iOS y Android.

## Expo (nuevo)

```bash
npm run dev
npm run dev:expo
```

- Web: `http://localhost:8081`
- iOS/Android: development build con `npx expo run:ios` o `npx expo run:android` dentro de `apps/expo`
- Scheme: `clusterag://auth/google`

La sesión nativa usa `Authorization: Bearer` además de la cookie del SPA actual.

## Capacitor (actual, hasta el corte)

El proyecto Capacitor sigue disponible mientras Expo alcanza paridad y se publica en las tiendas.

```bash
npm run build
npm run mobile:sync
npm run mobile:android
npm run mobile:ios
```

No retires `ios/`, `android/` ni los scripts `mobile:*` hasta que las tiendas publiquen la app Expo.
