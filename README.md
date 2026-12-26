# Chinesisch-Trainer

Eine App für deutschsprachige Chinesisch-Anfänger. Du übersetzt Sätze, und die App verwaltet dabei deinen Wortschatz nach HSK 3.0 (Lehrplan ab 2026).

## Starten

Du brauchst [Node.js](https://nodejs.org) ab Version 22.13.

```sh
git clone https://github.com/toki79/chinesisch.git
cd chinesisch
npm install
npm start
```

Öffne danach <http://localhost:4321>. Mit `PORT=5000 npm start` nimmst du einen anderen Port.

## Was die App kann

- Sätze in beide Richtungen übersetzen, Pinyin lässt sich ausblenden
- 300 Wörter und 172 Übungssätze für HSK 1
- Neue Sätze bringen möglichst wenige unbekannte Wörter auf einmal, falsche kommen bald wieder
- Jedes Wort ist „neu“, „lerne ich“ oder „bekannt“
- Eine KI bewertet Antworten, die von der Musterlösung abweichen, und erfindet auf Wunsch neue Sätze

Ohne KI vergleichst du solche Antworten selbst mit der Musterlösung.

## KI einstellen

Unter „Einstellungen“ stehen zur Wahl:

| Anbieter | Was du brauchst |
| --- | --- |
| Ollama | [Ollama](https://ollama.com) mit einem installierten Modell, das Chinesisch und Deutsch kann |
| OpenAI-kompatibel | Adresse, Zugangsschlüssel und Modell des Dienstes |
| Claude | Zugangsschlüssel von Anthropic |

Kleine lokale Modelle bewerten manchmal falsch. Bei einem Cloud-Anbieter werden deine Antworten zur Bewertung dorthin geschickt.

## Wo liegen die Daten?

In einer SQLite-Datei unter `lokal/chinesisch.sqlite` auf deinem Rechner. Dort stehen auch die Zugangsschlüssel, unverschlüsselt. Der Ordner wird nicht in Git aufgenommen. Zum Sichern beendest du die App und kopierst den Ordner. Einen anderen Ort legst du mit `CHINESISCH_DB=/pfad/datei.sqlite npm start` fest.

Die App ist nur vom eigenen Rechner aus erreichbar. Der Lernstand ist schon nach Benutzern getrennt, eine Anmeldung gibt es aber noch nicht.

## Entwicklung

`npm test` startet die Tests. Wörter stehen in `data/hsk1.tsv`, Sätze in `data/saetze-hsk1.txt`. Änderungen daran übernimmt die App beim nächsten Start.

## Quellen

Die HSK-1-Wortliste stammt aus [hsk-syllabus-vocabulary-parser](https://github.com/Punpuf/hsk-syllabus-vocabulary-parser) (MIT) und wurde mit [hsk-3.0-resources](https://github.com/hskboost/hsk-3.0-resources) abgeglichen. Deutsche Bedeutungen und Übungssätze wurden mit Claude erstellt und nicht von Muttersprachlern geprüft.
