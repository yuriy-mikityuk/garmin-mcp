# Garmin: свой архив данных и тренировки на часы через intervals.icu

Здесь две вещи для работы со своими данными Garmin из Claude, обе бесплатные.

`archive/` это локальный архив в SQLite. В нём основное из официального Garmin Personal API (дневные сводки, сон, HRV, VO2 max, Body Battery, пульс, SpO2, активности с исходными файлами) и экспорты аккаунтов Garmin и Strava. Ещё он умеет делать копию на другой диск и заливать историю тренировок в intervals.icu. Работает на Node 24 без npm-зависимостей. Проверялся на macOS.

`patches/garmin-mcp-intervals-write.patch` это патч к [colincooperio/garmin-mcp](https://github.com/colincooperio/garmin-mcp) 1.5.0. Garmin Personal API только читает, поэтому плановая тренировка попадает на часы через календарь intervals.icu, а он отправляет её в Garmin Connect. Патч добавляет серверу четыре инструмента: список, создание, изменение и удаление плановых тренировок.

## Архив

Нужны Node 24 или новее и ключ Garmin Personal API (https://connect.garmin.com/app/settings/personalApiToken). `bin/archive` ищет Node в `~/.nvm`, `/opt/homebrew` и `/usr/local`, а не в PATH. Ключи лежат в `.env` в корне репозитория, рядом с `archive/`. Два ключа intervals.icu нужны только для `upload-intervals`, номер спортсмена есть в адресе профиля:

```sh
GARMIN_API_KEY=...
INTERVALS_API_KEY=...
INTERVALS_ATHLETE_ID=i123456
```

Команды, из папки `archive/`:

```sh
bin/archive sync                     # синхронизация, до 400 запросов за запуск, дальше продолжит с того же места
bin/archive sync --budget 950        # побольше за раз, для первой загрузки длинной истории
bin/archive status                   # что есть, чего не хватает, последние запуски
bin/archive schema                   # представления и их колонки
bin/archive query "SELECT ..."       # только читающие запросы
bin/archive import export.zip        # экспорт аккаунта Garmin или Strava
bin/archive backup /Volumes/Disk/garmin-archive   # копия на другой диск, папка задаётся один раз
bin/archive upload-intervals         # показывает, что уйдёт в intervals.icu; с --go отправляет
bin/archive dashboard --open         # страница с графиками, archive/data/dashboard.html
bin/archive test
```

`dashboard` собирает одну HTML-страницу: прошлая ночь и план на неделю, режим сна, статус тренированности, VO2 max, прогнозы забегов и фитнес-возраст, HRV, пульс покоя и сон против своей нормы, объём тренировок по месяцам. Графики рисует сама страница, без библиотек, и ничего не загружает из сети. Базу команда только читает. План на 7 дней она берёт из intervals.icu, если в `.env` есть его ключ; с `--offline` не делает ни одного запроса. Страница не обновляется сама: это снимок на момент запуска. Активности, которые не надо считать (перелёт, записанный как поездка, вторая запись той же тренировки), перечисляются в `archive/data/dashboard-exclude`, по одной на строку: `strava:<номер>` или `garmin:<номер>`. Если в `.env` задан `REMIND_DATA_DIR`, папка данных [REMind](https://github.com/yuriy-mikityuk/remind-eeg), на странице появляются записи обруча Muse: из них берутся только время начала и длительность.

Блок «Режим сна» рисует каждый эпизод сна, ночной и дневной, по суткам с 18:00 до 18:00 и считает подъёмы к цели. Цель задаётся в `archive/data/wake-goals`, по строке на изменение: `2026-12-01 08:00` значит «с 1 декабря вставать к 08:00». Подъём дня это конец последнего эпизода сна, который начался в эти сутки раньше цели, если среди них есть ночной сон; он засчитан, если не позже цели плюс 30 минут. Без ночного сна до цели подъёма нет: день не засчитан, обрывает серию и не входит в медианы. Ниже идёт итог по неделям: медианы засыпания и подъёма, самый ранний и поздний подъём, дни с дневным сном больше 30 минут и ночи короче 6 часов. Оценку сна, стадии и SpO2 блок не берёт.

Страницу можно держать на своём сервере. `bin/publish-dashboard.sh` отправляет её по SSH, если в `.env` заданы `HEALTH_UPLOAD` (пользователь и сервер) и `HEALTH_UPLOAD_KEY` (ключ). На сервере этому ключу стоит разрешить одно: принять страницу со стандартного входа (forced command в `authorized_keys`), и закрыть страницу паролем. `bin/hourly.sh` раз в час делает маленькую синхронизацию, до 40 запросов, пересобирает страницу и отправляет её; шаблон задачи для launchd: `archive/launchd/garmin-dashboard.plist.template`.

Отдельного MCP-сервера у архива нет: Claude Code спрашивает его через `bin/archive query`. База, файлы активностей и экспорты лежат в `archive/data/`, папка закрыта для других пользователей. Ни данные, ни ключи в git не попадают, см. `.gitignore`. Экспорты аккаунтов заказываются на сайтах: у Garmin это Export Your Data в настройках аккаунта, у Strava Download your account.

Ежедневный запуск на macOS: шаблон `archive/launchd/garmin-archive.plist.template`, команды установки и снятия написаны в нём. После синхронизации он сам обновляет копию на другом диске, если она настроена.

`upload-intervals` отправляет исходные файлы: FIT каждой активности Garmin и файл каждой тренировки, которая есть только в Strava. Каждая загрузка пишется в журнал, поэтому повторный запуск пропускает отправленное раньше и то, что в intervals.icu уже есть. Даже без `--go` команда спрашивает у intervals.icu список активностей, так что ключи нужны и для неё. Перед первой загрузкой стоит прочитать начало `archive/src/intervals-upload.ts`. GPX из приложения Strava не отмечают паузы, и intervals.icu прибавил бы к дистанции прямую через паузу. Такие файлы уходят как FIT, где паузы вырезаны по дистанции Strava (`archive/src/gpx-fit.ts`). Описание тренировки из Strava отправляется вместе с ней.

## Патч к garmin-mcp

Из корня репозитория:

```sh
git clone https://github.com/colincooperio/garmin-mcp
cd garmin-mcp
git checkout ed954bfb5f059ad8b84a78daba1f8baebbcd471d
git am ../patches/garmin-mcp-intervals-write.patch
npm ci --ignore-scripts
```

Готовые сборки автора (`garmin-mcp.mcpb`, `npx garmin-mcp@latest`) патча не содержат, поэтому сервер запускается из этого клона. Локально в Claude Code, с тем же `.env`:

```sh
claude mcp add garmin -s user -- node --env-file="$PWD/../.env" --experimental-strip-types --no-warnings "$PWD/src/stdio.ts"
```

В облаке воркер разворачивается из этого клона по инструкции автора, а ключи intervals.icu добавляются как секреты: `npx wrangler secret put INTERVALS_API_KEY` и `npx wrangler secret put INTERVALS_ATHLETE_ID`.

Инструменты записи появляются, только когда заданы оба ключа, без них сервер такой же, как у автора. Менять и удалять можно только тренировки, гонки и заметки инструменты не трогают. Чтобы тренировка дошла до часов, в intervals.icu должен быть подключён Garmin с выгрузкой плановых тренировок. Он отправляет тренировки на ближайшие 7 дней.

## Лицензия

MIT. `archive/src/vendor/` это копия клиента Garmin из colincooperio/garmin-mcp под его лицензией MIT, текст в `archive/src/vendor/LICENSE`.
