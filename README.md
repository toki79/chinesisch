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

- Sätze lesen (Chinesisch → Deutsch), sagen (Deutsch → Chinesisch) und hören (ohne Text). Alles wechselt sich ab, oder du wählst eine Übung. Hören lässt sich beim gemischten Üben abschalten
- Jedes Wort hat einen eigenen Lernstand für Lesen, Sagen und Hören. Zum Sagen kommt es beim gemischten Üben erst, wenn du es lesen kannst, zum Hören, wenn es beim Lesen schon einmal vorkam
- Töne unterscheiden: eine Silbe hören, den Ton antippen, danach alle vier vergleichen. Verwechselte Töne kommen öfter
- Pinyin bleibt verdeckt, bis du die Lösung siehst oder auf ein Wort tippst
- 300 Wörter und 423 Übungssätze für HSK 1, dazu auf Wunsch 197 Wörter und 545 Sätze für HSK 2. Jedes Wort steht in mindestens drei Sätzen
- HSK 2 schaltest du in den Einstellungen ein. Zuerst kommen die restlichen neuen Wörter aus HSK 1. Nach dem Abschalten ruhen die HSK-2-Wörter, ihr Lernstand bleibt erhalten
- Tippen oder im Kopf übersetzen, dann die Lösung aufdecken und „Gewusst“ oder „Nicht gewusst“ wählen
- Auf Anhieb gewusste Wörter gelten gleich als bekannt. Andere sind bekannt, wenn du sie dreimal hintereinander weißt, ohne nachzuschlagen. Wiederholt wird nach 1, 3, 7, 16, 35 und 90 Tagen, falsche Wörter kommen nach zehn Minuten wieder
- Fehlten in einem Satz nur einzelne Wörter, tippst du sie nach dem Aufdecken an. Dann kommen nur diese wieder: nach ein paar Aufgaben als einzelne Karte, später in einem anderen Satz
- Wer Pinyin oder Bedeutung eines Wortes nachschlägt, bekommt es ebenfalls bald wieder
- Verwechselte Zeichen wie 买 und 卖: Nach dem Aufdecken wählst du, womit du ein Wort verwechselt hast. Die App zeigt beide mit einer Merkhilfe und fragt das Paar danach gezielt ab, auch als Lücke in einem Satz
- Neue Wörter kommen in deinem Tempo: immer weiter, solange du die Wörter kannst. Sind zehn noch unsicher, übt die App erst diese
- Sätze und Wörter anhören, nachsprechen und Antworten einsprechen
- Mit der KI kleine Gespräche auf Chinesisch führen, mit Pinyin, Übersetzung und Korrektur
- Eine KI bewertet Antworten, die von der Musterlösung abweichen, und erfindet auf Wunsch neue Sätze. Liegt sie daneben, änderst du das Urteil

Ohne KI vergleichst du solche Antworten selbst mit der Musterlösung.

## KI einstellen

Unter „Einstellungen“ stehen zur Wahl:

| Anbieter | Was du brauchst |
| --- | --- |
| Ollama | [Ollama](https://ollama.com) mit einem installierten Modell, das Chinesisch und Deutsch kann |
| OpenAI-kompatibel | Adresse, Zugangsschlüssel und Modell des Dienstes |
| Claude | Zugangsschlüssel von Anthropic |

Kleine lokale Modelle bewerten manchmal falsch. Bei einem Cloud-Anbieter werden deine Antworten zur Bewertung dorthin geschickt.

Ollama kann auch auf einem anderen Rechner im Heimnetz laufen. Starte es dort mit `OLLAMA_HOST=0.0.0.0` und trage in der App `http://<IP-Adresse>:11434` ein. Ollama fragt nach keinem Passwort, gib den Port also nicht ins Internet frei.

## Hören und Sprechen

Zum Vorlesen lädst du in den Einstellungen am besten die eingebaute Stimme ([Kokoro](https://github.com/hexgrad/kokoro), rund 190 MB in `lokal/modelle`). Sie läuft nur auf deinem Rechner. Ohne sie nutzt die App die chinesischen Stimmen deines Betriebssystems. Einzelne Wörter und die Silben der Tonübung sind echte Aufnahmen, soweit es welche gibt, weil Computerstimmen einzelne Silben oft mit falschem Ton sprechen. Für die Spracherkennung gibt es vier Wege:

- **Eingebaut** (empfohlen): Das Mandarin-Modell [SenseVoice](https://github.com/FunAudioLLM/SenseVoice) läuft nur auf deinem Rechner. Lade es einmal in den Einstellungen, es braucht rund 240 MB in `lokal/modelle`.
- **Im Browser**: Chrome oder Safari. In Safari muss in den Systemeinstellungen Siri oder Diktieren eingeschaltet sein. Je nach Browser geht die Aufnahme zur Erkennung ins Internet. Die Einstellungen zeigen, ob die Erkennung auf deinem Rechner läuft.
- **Diktierprogramm**: zum Beispiel Hex. Du diktierst direkt in die Eingabefelder. Nötig ist ein Modell, das Chinesisch kann, in Hex also Whisper statt Parakeet, mit Chinesisch als Sprache.
- **Eigener Dienst**: jede OpenAI-kompatible Schnittstelle für Transkription, zum Beispiel Ollama mit `gemma4:e2b`.

Die Aufnahme endet von selbst nach 2,5 Sekunden Pause. Danach bleibt das Mikrofon noch eine Minute bereit, damit der nächste Satz sofort beginnen kann. In dieser Zeit wird nichts gespeichert. Mit „Meine Aufnahme“ hörst du sie danach an und siehst, ob etwas abgeschnitten wurde oder die Aussprache nicht verstanden wurde.

Das Nachsprechen prüft, ob deine Silben verstanden werden. Mit der eingebauten Erkennung prüft es auch die Töne, ebenso das Einsprechen einer Übersetzung und deine Beiträge im Gespräch. Lade dafür in den Einstellungen die Tonprüfung (33 MB). Unter jeder Silbe siehst du, wie der Ton verlaufen soll und wie deine Stimme verlaufen ist.

Die Tonprüfung ist eine Hilfe, kein Urteil. Im Test mit Computerstimmen, die beim Training fehlten, meldete sie 55 % der falschen Töne als falsch und weitere 29 % als nicht eindeutig. Sie beanstandete aber auch 4 % der richtigen. Neutrale Töne prüft sie nicht. Sie kombiniert die gemessene Tonhöhe mit einem [kleinen Mandarin-Modell](https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models). Die Gewichte in `data/tonmodell.json` sind mit Kokoro-Stimmen und mit Aufnahmen aus [audio-cmn](https://github.com/hugolpz/audio-cmn) von Chen Wang und Yue Tan (CC BY-SA) trainiert.

## Aktualisieren

App beenden, dann `git pull`, `npm install` und `npm start`. Der Lernstand bleibt erhalten.

## Wo liegen die Daten?

In einer SQLite-Datei unter `lokal/chinesisch.sqlite` auf deinem Rechner. Dort stehen auch die Zugangsschlüssel, unverschlüsselt. Der Ordner wird nicht in Git aufgenommen. Zum Sichern beendest du die App und kopierst den Ordner. Einen anderen Ort legst du mit `CHINESISCH_DB=/pfad/datei.sqlite npm start` fest.

Die App ist nur vom eigenen Rechner aus erreichbar. Der Lernstand ist schon nach Benutzern getrennt, eine Anmeldung gibt es aber noch nicht.

## Entwicklung

`npm test` startet die Tests. Wörter stehen in `data/hsk1.tsv` und `data/hsk2.tsv`, Sätze in `data/saetze-hsk1.txt` und `data/saetze-hsk2.txt`, ähnliche Zeichen mit Merkhilfe in `data/paare.tsv`. Änderungen daran übernimmt die App beim nächsten Start.

## Quellen

Die HSK-1-Wortliste stammt aus [hsk-syllabus-vocabulary-parser](https://github.com/Punpuf/hsk-syllabus-vocabulary-parser) (MIT) und wurde mit [hsk-3.0-resources](https://github.com/hskboost/hsk-3.0-resources) abgeglichen, die HSK-2-Liste stammt von dort. Die Aufnahmen in `data/aufnahmen` stammen aus [audio-cmn](https://github.com/hugolpz/audio-cmn): Silben von Chen Wang, Wörter von Yue Tan, beide CC BY-SA. Die eingebaute Spracherkennung nutzt [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache 2.0). Deutsche Bedeutungen, Merkhilfen und Übungssätze wurden mit Claude erstellt und nicht von Muttersprachlern geprüft.
