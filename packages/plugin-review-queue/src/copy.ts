type Copy = {
  readonly title: string;
  readonly conversations: Readonly<Partial<Record<Intl.LDMLPluralRule, string>>> & {
    readonly other: string;
  };
  readonly conversationFiles: string;
  readonly unviewedFiles: string;
  readonly incomplete: string;
  readonly noFiles: string;
  readonly viewedUnavailable: string;
  readonly nothingReported: string;
};

const english: Copy = {
  title: "Review queue",
  conversations: {
    one: "{count} unresolved conversation",
    other: "{count} unresolved conversations",
  },
  conversationFiles: "Files with unresolved conversations",
  unviewedFiles: "Unviewed files",
  incomplete:
    "The queue may be incomplete while files or conversations are missing from the loaded diff.",
  noFiles: "No files are loaded in this diff yet.",
  viewedUnavailable: "Viewed status is unavailable for some loaded files.",
  nothingReported: "No unresolved conversations or unviewed files are reported in the loaded diff.",
};

const translations: Readonly<Record<string, Copy>> = {
  de: {
    title: "Review-Warteschlange",
    conversations: {
      one: "{count} offener Kommentarverlauf",
      other: "{count} offene Kommentarverläufe",
    },
    conversationFiles: "Dateien mit offenen Kommentarverläufen",
    unviewedFiles: "Nicht angesehene Dateien",
    incomplete:
      "Hier erscheinen nur geladene Dateien. Die Anzahl der offenen Kommentarverläufe kann unvollständig sein.",
    noFiles: "Für diesen Diff wurden noch keine Dateien geladen.",
    viewedUnavailable: "Für einige geladene Dateien ist der Status nicht verfügbar.",
    nothingReported:
      "Im geladenen Diff sind keine offenen Kommentarverläufe oder ungesehenen Dateien gemeldet.",
  },
  es: {
    title: "Cola de revisión",
    conversations: {
      one: "{count} conversación pendiente",
      other: "{count} conversaciones pendientes",
    },
    conversationFiles: "Archivos con conversaciones pendientes",
    unviewedFiles: "Archivos sin revisar",
    incomplete:
      "Solo se muestran los archivos cargados. El recuento de conversaciones puede estar incompleto.",
    noFiles: "Aún no hay archivos cargados en este diff.",
    viewedUnavailable: "No se conoce el estado de revisión de algunos archivos cargados.",
    nothingReported:
      "No se indican conversaciones pendientes ni archivos sin revisar en el diff cargado.",
  },
  fr: {
    title: "File de révision",
    conversations: {
      one: "{count} conversation non résolue",
      other: "{count} conversations non résolues",
    },
    conversationFiles: "Fichiers avec des conversations non résolues",
    unviewedFiles: "Fichiers non consultés",
    incomplete:
      "Seuls les fichiers chargés sont affichés. Le nombre de conversations peut être incomplet.",
    noFiles: "Aucun fichier de ce diff n’est encore chargé.",
    viewedUnavailable: "Le statut de consultation de certains fichiers chargés est indisponible.",
    nothingReported:
      "Aucune conversation non résolue ni aucun fichier non consulté n’est signalé dans le diff chargé.",
  },
  ja: {
    title: "レビューキュー",
    conversations: { other: "未解決の会話 {count} 件" },
    conversationFiles: "未解決の会話があるファイル",
    unviewedFiles: "未閲覧のファイル",
    incomplete:
      "読み込まれたファイルのみ表示しています。会話の件数は実際より少ない場合があります。",
    noFiles: "この差分にはまだファイルが読み込まれていません。",
    viewedUnavailable: "一部のファイルの閲覧状況を取得できません。",
    nothingReported: "読み込まれた差分には、未解決の会話や未閲覧のファイルは報告されていません。",
  },
  ko: {
    title: "리뷰 대기열",
    conversations: { other: "미해결 대화 {count}개" },
    conversationFiles: "미해결 대화가 있는 파일",
    unviewedFiles: "미확인 파일",
    incomplete: "불러온 파일만 표시합니다. 대화 수가 실제보다 적을 수 있습니다.",
    noFiles: "아직 이 변경 사항에 불러온 파일이 없습니다.",
    viewedUnavailable: "불러온 파일 중 일부의 확인 상태를 알 수 없습니다.",
    nothingReported: "불러온 변경 사항에 기록된 미해결 대화나 미확인 파일이 없습니다.",
  },
  pl: {
    title: "Kolejka przeglądu",
    conversations: {
      one: "{count} nierozwiązana rozmowa",
      few: "{count} nierozwiązane rozmowy",
      other: "{count} nierozwiązanych rozmów",
    },
    conversationFiles: "Pliki z nierozwiązanymi rozmowami",
    unviewedFiles: "Niewyświetlone pliki",
    incomplete: "Wyświetlane są tylko wczytane pliki. Liczba rozmów może być niepełna.",
    noFiles: "Nie wczytano jeszcze żadnych plików tej różnicy.",
    viewedUnavailable: "Stan wyświetlenia niektórych wczytanych plików jest niedostępny.",
    nothingReported:
      "We wczytanej różnicy nie zgłoszono nierozwiązanych rozmów ani niewyświetlonych plików.",
  },
  pt: {
    title: "Fila de revisão",
    conversations: { one: "{count} conversa pendente", other: "{count} conversas pendentes" },
    conversationFiles: "Arquivos com conversas pendentes",
    unviewedFiles: "Arquivos não visualizados",
    incomplete:
      "Apenas os arquivos carregados são exibidos. A contagem de conversas pode estar incompleta.",
    noFiles: "Nenhum arquivo deste diff foi carregado ainda.",
    viewedUnavailable: "O status de visualização de alguns arquivos carregados está indisponível.",
    nothingReported:
      "Nenhuma conversa pendente ou arquivo não visualizado foi indicado no diff carregado.",
  },
  ru: {
    title: "Очередь проверки",
    conversations: {
      one: "{count} нерешённое обсуждение",
      few: "{count} нерешённых обсуждения",
      other: "{count} нерешённых обсуждений",
    },
    conversationFiles: "Файлы с нерешёнными обсуждениями",
    unviewedFiles: "Непросмотренные файлы",
    incomplete: "Показаны только загруженные файлы. Число обсуждений может быть неполным.",
    noFiles: "Файлы для этого сравнения ещё не загружены.",
    viewedUnavailable: "Для некоторых загруженных файлов неизвестно, были ли они просмотрены.",
    nothingReported:
      "В загруженных изменениях нет сведений о нерешённых обсуждениях или непросмотренных файлах.",
  },
  sv: {
    title: "Granskningskö",
    conversations: { one: "{count} olöst konversation", other: "{count} olösta konversationer" },
    conversationFiles: "Filer med olösta konversationer",
    unviewedFiles: "Ovisade filer",
    incomplete: "Endast inlästa filer visas. Antalet konversationer kan vara ofullständigt.",
    noFiles: "Inga filer för den här diffen har lästs in än.",
    viewedUnavailable: "Visningsstatus saknas för vissa inlästa filer.",
    nothingReported: "Den inlästa diffen visar inga olösta konversationer eller ovisade filer.",
  },
  zh: {
    title: "审查队列",
    conversations: { other: "{count} 条未解决的对话" },
    conversationFiles: "有未解决对话的文件",
    unviewedFiles: "未查看的文件",
    incomplete: "仅显示已加载的文件。对话数量可能不完整。",
    noFiles: "此差异中尚未加载任何文件。",
    viewedUnavailable: "部分已加载文件的查看状态不可用。",
    nothingReported: "当前已加载的差异中没有报告未解决的对话或未查看的文件。",
  },
};

export function getReviewQueueCopy(locale: string) {
  const language = locale.split(/[-_]/)[0]?.toLowerCase() ?? "en";
  const localized = Object.hasOwn(translations, language) ? translations[language] : undefined;
  const copy = localized ?? english;
  const plural = new Intl.PluralRules(localized ? language : "en");
  const number = new Intl.NumberFormat(localized ? language : "en");
  return {
    ...copy,
    formatNumber: number.format,
    conversations: (count: number) =>
      (copy.conversations[plural.select(count)] ?? copy.conversations.other).replace(
        "{count}",
        number.format(count),
      ),
  };
}
