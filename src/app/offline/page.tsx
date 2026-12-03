import { OfflineApp } from "@/components/offline/offline-app";

// Offline oldal: a szerver csak a (személyes adatot nem tartalmazó) felületet adja,
// minden adatot (készletek, haladás, fiók) a böngésző olvas be a saját tárolójából. Ezért a service worker eltárolhatja.
export default function OfflinePage() {
  return <OfflineApp />;
}
