import type { BrowserActionResult } from "@t3tools/plugin-api/ui";

type Labels = Record<BrowserActionResult["status"] | "open" | "reload", string>;

const english: Labels = {
  open: "Open test page",
  reload: "Reload",
  dispatched: "Browser action requested",
  refused: "Browser action unavailable",
  failed: "Browser action failed",
};

const translations: Readonly<Record<string, Labels>> = {
  de: {
    open: "Testseite öffnen",
    reload: "Neu laden",
    dispatched: "Browseraktion angefordert",
    refused: "Browseraktion nicht verfügbar",
    failed: "Browseraktion fehlgeschlagen",
  },
  es: {
    open: "Abrir página de prueba",
    reload: "Recargar",
    dispatched: "Acción del navegador solicitada",
    refused: "Acción del navegador no disponible",
    failed: "Error en la acción del navegador",
  },
  fr: {
    open: "Ouvrir la page de test",
    reload: "Recharger",
    dispatched: "Action du navigateur demandée",
    refused: "Action du navigateur indisponible",
    failed: "Échec de l’action du navigateur",
  },
  ja: {
    open: "テストページを開く",
    reload: "再読み込み",
    dispatched: "ブラウザー操作をリクエストしました",
    refused: "ブラウザー操作を実行できません",
    failed: "ブラウザー操作に失敗しました",
  },
  ko: {
    open: "테스트 페이지 열기",
    reload: "새로고침",
    dispatched: "브라우저 작업을 요청했습니다",
    refused: "브라우저 작업을 사용할 수 없습니다",
    failed: "브라우저 작업에 실패했습니다",
  },
  pl: {
    open: "Otwórz stronę testową",
    reload: "Odśwież",
    dispatched: "Zlecono działanie przeglądarki",
    refused: "Działanie przeglądarki niedostępne",
    failed: "Działanie przeglądarki nie powiodło się",
  },
  "pt-BR": {
    open: "Abrir página de teste",
    reload: "Recarregar",
    dispatched: "Ação do navegador solicitada",
    refused: "Ação do navegador indisponível",
    failed: "Falha na ação do navegador",
  },
  ru: {
    open: "Открыть тестовую страницу",
    reload: "Перезагрузить",
    dispatched: "Действие браузера запрошено",
    refused: "Действие браузера недоступно",
    failed: "Не удалось выполнить действие браузера",
  },
  sv: {
    open: "Öppna testsida",
    reload: "Ladda om",
    dispatched: "Webbläsaråtgärd begärd",
    refused: "Webbläsaråtgärden är inte tillgänglig",
    failed: "Webbläsaråtgärden misslyckades",
  },
  zh: {
    open: "打开测试页面",
    reload: "重新加载",
    dispatched: "已请求浏览器操作",
    refused: "浏览器操作不可用",
    failed: "浏览器操作失败",
  },
};

export function browserActionLabels(locale: string | undefined): Labels {
  return locale && Object.hasOwn(translations, locale) ? translations[locale]! : english;
}
