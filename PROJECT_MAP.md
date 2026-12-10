# Карта проекта «Детский сад»

## Архитектура

Статический портал сети «Бублик». [index.html](index.html) содержит экраны и шаблоны, [style.css](style.css) — оформление и адаптивность. [script.js](script.js) ведёт состояние сессии и периода, рассчитывает черновик и обновляет DOM. Браузер берёт настройки из [config.js](config.js) и обращается через SDK к Supabase Auth, таблицам и RPC. Роль в `profiles` определяет доступность экранов, сервер проверяет права через RLS и RPC. Блоки графика и зон на сегодня используют `bishkekToday()`. Список задач сотрудника использует серверный операционный день через `staff_active_tasks`.

[Клиентские соглашения](README_DEVELOPER.md) описывают шаблоны, экранирование и события обновления. [DATABASE.md](DATABASE.md) описывает базовую схему на дату экспорта. Для действующих определений функций учитывайте [последующие миграции](supabase/migrations/README.md).

[Локальный архитектурный кандидат](MULTI_TENANT_ARCHITECTURE_PLAN.md#локальный-архитектурный-кандидат-от-10-декабря-2026-года) описывает подразделения, снимки периода, операционный день задач и делегирование.

## Модули

Клиентские функции и селекторы в таблице ищите в [script.js](script.js), селекторы разметки — в [index.html](index.html). Базовые RPC, триггеры и RLS находятся в [базовой миграции](supabase/migrations/20261206000000_baseline_test.sql).

| Модуль | Точки входа в клиенте | Сервер и данные |
| --- | --- | --- |
| Вход, регистрация, роли | `init()`, `enter()`, `loadRegistrationRequests()`, [reset-password.html](reset-password.html) | Supabase Auth, `profiles`, `registration_requests`, `approve_registration` |
| Периоды и пожелания | `choosePeriod()`, `loadPeriod()`, `renderAvailability()`, `renderRequestState()` | `periods`, `availability` |
| Черновик и версии графика | `#generate`, `eligible()`, `issues()`, `renderDraft()`, `renderSchedule()` | `schedule_drafts`, `schedule_versions`, `assignments` |
| Публикация | `#publish`, `lockPublication()`, `publicationStorageKey()` | [`publish_schedule_once`](supabase/migrations/20261207010000_idempotent_schedule_publication.sql) вызывает [`publish_schedule` и `generate_schedule_tasks`](supabase/migrations/20261207000000_atomic_schedule_task_publication.sql) в одной транзакции |
| Задачи на сегодня и ручные назначения | `loadTasks()`, `taskGroups()`, `updateTaskEmployees()`, `#generateTasks` | `task_items`, `complete_task`, `generate_tasks_for_version` из [миграции переноса](supabase/migrations/20261207000000_atomic_schedule_task_publication.sql) |
| Справочник и история задач | `loadCatalog()`, `mutate()`, блок «История задач для администратора» с `latest()` и `load()` | `task_templates`, `task_items`, `archive_task_template`, `reassign_task` |
| Зоны, летник и календарь | `loadZoneSettings()`, `renderToday()`, `loadZones()`, `renderCalendar()` | `zone_definitions`, `zone_assignments`, `auto_zones_after_assignments` → `generate_zones_for_version`, `set_period_terrace`, `swap_employee_zones` |

## Бизнес-правила

[AGENTS.md](AGENTS.md#бизнес-правила) закрепляет правила переноса задач и сохранения истории. [Контракт публикации](README_DEVELOPER.md#публикация-и-распределение) описывает незатронутые и пустые смены, повторы запроса и конфликт версий. Зоны рассчитывает отдельный триггер в той же транзакции. При работе над зонами проверяйте его поведение для обеих смен дня.

## Публикация и состояние TEST на 7 декабря 2026 года

- Клиент использует `publish_schedule_once`. Обе миграции публикации применены в TEST по данным аудита. Мультитенантный клиент `a599c3b` размещён на [тестовом GitHub Pages](https://j1yu-kun.github.io/waiter-schedule-test/). Статус приёмки на домене приведён в [отчёте](FULL_AUDIT_REPORT.md#выкладка-мультитенантного-клиента-на-test-pages--7-декабря-2026).
- Повтор после потери ответа, гонка двух администраторов и чтение новой версии после обновления страницы проверены в TEST. Автоматическое обновление вкладок добавлено и проверено в следующем этапе. Восстановление ранее пропущенных задач остаётся отдельной работой. Подробности и результаты в [разделе стабилизации](FULL_AUDIT_REPORT.md#стабилизация-публикации--7-декабря-2026-года).

## Проверки по задаче

| Область | Существующая проверка |
| --- | --- |
| Ролевой и мобильный интерфейс, восстановление пароля, повтор публикации на клиенте | [tests/portal.spec.js](tests/portal.spec.js) с [подменой SDK](tests/fixture-sdk.js). Запуск в [DEVELOPMENT.md](DEVELOPMENT.md#браузерные-проверки). |
| Реальный вход и чтение под admin и staff | [tests/auth.spec.js](tests/auth.spec.js). Условия запуска в [DEVELOPMENT.md](DEVELOPMENT.md#браузерные-проверки). |
| Публикация, перенос задач, откат и конкурентные запросы | [tests/schedule-publication.sql](tests/schedule-publication.sql) и `tests/publication-concurrency-*.sql` запускает [tools/test-schedule-publication.ps1](tools/test-schedule-publication.ps1). Требования в [руководстве по миграциям](supabase/migrations/README.md#перенос-задач-при-публикации). |
| Сквозной сценарий с записью в TEST для публикации, задач и зон | [tests/publication-live-e2e.mjs](tests/publication-live-e2e.mjs). Условия и результаты в [разделе стабилизации](FULL_AUDIT_REPORT.md#стабилизация-публикации--7-декабря-2026-года). |

[AUDIT_REPORT.md](AUDIT_REPORT.md) и ранние разделы [FULL_AUDIT_REPORT.md](FULL_AUDIT_REPORT.md) фиксируют состояние на момент соответствующих проверок. Для задач по публикации начинайте с раздела стабилизации и кода актуальных миграций.

## Синхронизация и сохранение сессии

- [Клиентское описание](README_DEVELOPER.md#синхронизация-и-сессии) задаёт контракт восстановления доступа, Realtime-ревизий и защиты редактора.
- [Миграция Realtime и сессий](supabase/migrations/20261207020000_portal_realtime_and_sessions.sql) содержит публикацию ревизий и серверную проверку активного сеанса.
- [План восстановления задач](HISTORICAL_TASK_RECOVERY_PLAN.md) и [критерии коммерческой готовности](COMMERCIAL_READINESS.md) описывают последующие работы.

Регистрация новых сотрудников использует триггер на auth.users из миграции 20261207030000. Выбранный период хранится отдельно для проекта и пользователя. План разделения сетей и филиалов — [MULTI_TENANT_ARCHITECTURE_PLAN.md](MULTI_TENANT_ARCHITECTURE_PLAN.md).

Контракт клиентских прав задаёт [миграция ACL](supabase/migrations/20261207040000_client_privileges.sql), матрицу доступа проверяет [тест привилегий](tests/client-privileges.sql).

## Актуальная модель филиалов

Управляющий интерфейс и смена области — [tenant.js](tenant.js). Серверные роли, миграции и дальнейшие модули описаны в [архитектурном плане](MULTI_TENANT_ARCHITECTURE_PLAN.md). Проверки границ — [SQL](tests/tenant-boundaries.sql) и [живой Playwright](tests/publication-live-e2e.mjs). Текущая публикация Realtime содержит branch_revisions.

Потребность в сотрудниках в локальной версии этапа 10 настраивается в [филиальной форме](views/settings.js). Сохранение, версия публикации, проверки и откат описаны в [настройках филиала](BRANCH_CONFIGURATION.md).

Конструктор смен, правил и планировки — [views/branch-operations.js](views/branch-operations.js). Общий расчёт графика — [schedule-rules.js](schedule-rules.js). Серверные настройки, зоны и проверка обязательных правил находятся в [миграциях этапа 10](supabase/migrations/README.md#кандидат-этапа-10-и-журнал-test).

Этап 11 опубликован на TEST в коммите `a49b606`, журнал из 33 миграций. [Отчёт выкладки и проверки](TASK_DISTRIBUTION.md). Согласованные изменения после ручной приёмки описаны в [спецификации от 10 декабря](PRODUCT_SPEC_2026-12-10.md) и [дорожной карте](PRODUCT_ROADMAP.md).

## Контрольная версия SPA

[Маршруты, границы модулей и хранение контекста](UI_ARCHITECTURE.md) описывают слой [routes.js](routes.js) и отложенные представления в `views/`. [Продуктовые требования](PRODUCT_REQUIREMENTS.md) и [дорожная карта](PRODUCT_ROADMAP.md) фиксируют полномочия и будущие модули. [Отчёт о производительности](PERFORMANCE_AUDIT.md) содержит методику, результаты и статус ручной приёмки.

Клиент `cadb7ec` размещён на [TEST Pages](https://j1yu-kun.github.io/waiter-schedule-test/). Миграция `20261207140000` применена к Supabase TEST `bobmsfmxwpaccobbtwvw`. [Приёмка опубликованной SPA](FULL_AUDIT_REPORT.md#публикация-spa-на-test-pages)

## Рабочие пространства и регистрация

- [Маршруты и шапка](UI_ARCHITECTURE.md#маршруты-организации) реализованы в `routes.js` и `tenant.js`. Общая регистрация использует очередь заявок, а контакты открывает [отложенный справочник](views/employees.js).
- [Архитектура уведомлений](NOTIFICATION_ARCHITECTURE.md) описывает серверных производителей событий и клиентский модуль [notifications.js](notifications.js). [Порядок применения миграций](supabase/migrations/README.md#рабочие-пространства-и-уведомления)
- Сборка `5af058d` опубликована на TEST Pages. [Ссылки для проверки и результаты](FULL_AUDIT_REPORT.md#публикация-рабочих-пространств-на-test)
- Личный профиль загружается из [views/profile.js](views/profile.js). [Миграция профиля](supabase/migrations/20261207155000_self_profile.sql) предоставляет RPC для собственного аккаунта без филиального контекста. UX-сборка `5618651` опубликована на тестовом домене. [Контроль на TEST Pages](FULL_AUDIT_REPORT.md#публикация-ux-версии-на-test)

[Интерфейс настроек и исключений этапа 11-Б](BRANCH_CONFIGURATION.md#локальный-кандидат-11-б)

- [Рабочая навигация и компоненты локального UX-кандидата](UI_ARCHITECTURE.md#локальный-ux-кандидат-на-базе-2cccc55).
