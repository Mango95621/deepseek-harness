/** `sessionPanel` namespace dictionaries. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'sessionPanel'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'view.environment': 'ASPICE4.0',
  'section.environment': '环境',
  'project.edit': '编辑项目',
  'project.close': '关闭',
  'view.subagents': '子智能体',
  'empty.environment': '暂无内容',
  'empty.subagents': '暂无子智能体',
  'empty.config': '暂无配置项',
  'empty.environmentDetail': '与当前会话相关的信息会出现在这里。',
  'empty.subagentsDetail': '智能体委派工作时，子智能体会出现在这里。',
  'empty.configDetail': '项目跨越的代码库目录、输入物与它声明的编译服务器会出现在这里。',
  'project.label': '工作目录',
  'project.actions': '工作目录操作',
} as const

/** Every key of the `sessionPanel` namespace. */
export type SessionPanelKey = keyof typeof zh

/** English dictionary, key-identical to the Chinese source of truth. */
export const en: Record<SessionPanelKey, string> = {
  'view.environment': 'ASPICE4.0',
  'section.environment': 'Environment',
  'project.edit': 'Edit project',
  'project.close': 'Close',
  'view.subagents': 'Subagents',
  'empty.environment': 'Nothing to show yet.',
  'empty.subagents': 'No subagents yet.',
  'empty.config': 'Nothing configured yet.',
  'empty.environmentDetail': 'Facts about this Session appear here.',
  'empty.subagentsDetail': 'They appear here when an agent delegates work.',
  'empty.configDetail': 'The directories a project spans, its input documents, and the build servers it declares appear here.',
  'project.label': 'Working folder',
  'project.actions': 'Working folder actions',
}

/** Japanese dictionary. */
export const ja = {
  'view.environment': 'ASPICE4.0',
  'section.environment': '環境',
  'project.edit': 'プロジェクトを編集',
  'project.close': '閉じる',
  'view.subagents': 'サブエージェント',
  'empty.environment': '表示できる内容はまだありません。',
  'empty.subagents': 'サブエージェントはまだありません。',
  'empty.config': '設定項目はまだありません。',
  'empty.environmentDetail': 'このセッションに関する情報がここに表示されます。',
  'empty.subagentsDetail': 'エージェントが作業を委任すると、ここに表示されます。',
  'empty.configDetail': 'プロジェクトが持つコードベースのディレクトリ、入力文書、宣言したビルドサーバーがここに表示されます。',
  'project.label': '作業フォルダー',
  'project.actions': '作業フォルダーの操作',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary. */
export const es = {
  'view.environment': 'ASPICE4.0',
  'section.environment': 'Entorno',
  'project.edit': 'Editar proyecto',
  'project.close': 'Cerrar',
  'view.subagents': 'Subagentes',
  'empty.environment': 'Aún no hay nada que mostrar.',
  'empty.subagents': 'Aún no hay subagentes.',
  'empty.config': 'Aún no hay nada configurado.',
  'empty.environmentDetail': 'La información de esta sesión aparece aquí.',
  'empty.subagentsDetail': 'Aparecen aquí cuando un agente delega trabajo.',
  'empty.configDetail': 'Los directorios que abarca el proyecto, sus documentos de entrada y los servidores de compilación que declara aparecen aquí.',
  'project.label': 'Carpeta de trabajo',
  'project.actions': 'Acciones de la carpeta de trabajo',
} satisfies Record<keyof typeof en, string>

/** French dictionary. */
export const fr = {
  'view.environment': 'ASPICE4.0',
  'section.environment': 'Environnement',
  'project.edit': 'Modifier le projet',
  'project.close': 'Fermer',
  'view.subagents': 'Sous-agents',
  'empty.environment': 'Rien à afficher pour le moment.',
  'empty.subagents': 'Aucun sous-agent pour le moment.',
  'empty.config': 'Rien de configuré pour le moment.',
  'empty.environmentDetail': 'Les informations de cette session apparaissent ici.',
  'empty.subagentsDetail': 'Ils apparaissent ici quand un agent délègue du travail.',
  'empty.configDetail': 'Les répertoires du projet, ses documents d’entrée et ses serveurs de build déclarés apparaissent ici.',
  'project.label': 'Dossier de travail',
  'project.actions': 'Actions sur le dossier de travail',
} satisfies Record<keyof typeof en, string>

/** German dictionary. */
export const de = {
  'view.environment': 'ASPICE4.0',
  'section.environment': 'Umgebung',
  'project.edit': 'Projekt bearbeiten',
  'project.close': 'Schließen',
  'view.subagents': 'Subagenten',
  'empty.environment': 'Noch nichts anzuzeigen.',
  'empty.subagents': 'Noch keine Subagenten.',
  'empty.config': 'Noch nichts konfiguriert.',
  'empty.environmentDetail': 'Informationen zu dieser Sitzung erscheinen hier.',
  'empty.subagentsDetail': 'Sie erscheinen hier, wenn ein Agent Arbeit delegiert.',
  'empty.configDetail': 'Die Verzeichnisse des Projekts, seine Eingangsdokumente und die von ihm deklarierten Build-Server erscheinen hier.',
  'project.label': 'Arbeitsordner',
  'project.actions': 'Aktionen für den Arbeitsordner',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary. */
export const ru = {
  'view.environment': 'ASPICE4.0',
  'section.environment': 'Среда',
  'project.edit': 'Редактировать проект',
  'project.close': 'Закрыть',
  'view.subagents': 'Субагенты',
  'empty.environment': 'Пока нечего показать.',
  'empty.subagents': 'Субагентов пока нет.',
  'empty.config': 'Пока ничего не настроено.',
  'empty.environmentDetail': 'Сведения об этом сеансе появятся здесь.',
  'empty.subagentsDetail': 'Они появятся здесь, когда агент передаст работу.',
  'empty.configDetail': 'Каталоги, которые охватывает проект, его входные документы и объявленные им серверы сборки появятся здесь.',
  'project.label': 'Рабочая папка',
  'project.actions': 'Действия с рабочей папкой',
} satisfies Record<keyof typeof en, string>

/** Brazilian Portuguese dictionary. */
export const pt = {
  'view.environment': 'ASPICE4.0',
  'section.environment': 'Ambiente',
  'project.edit': 'Editar projeto',
  'project.close': 'Fechar',
  'view.subagents': 'Subagentes',
  'empty.environment': 'Ainda não há nada para mostrar.',
  'empty.subagents': 'Ainda não há subagentes.',
  'empty.config': 'Ainda não há nada configurado.',
  'empty.environmentDetail': 'As informações desta sessão aparecem aqui.',
  'empty.subagentsDetail': 'Eles aparecem aqui quando um agente delega trabalho.',
  'empty.configDetail': 'Os diretórios que o projeto abrange, seus documentos de entrada e os servidores de build que ele declara aparecem aqui.',
  'project.label': 'Pasta de trabalho',
  'project.actions': 'Ações da pasta de trabalho',
} satisfies Record<keyof typeof en, string>
