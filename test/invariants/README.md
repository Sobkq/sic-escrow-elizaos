# Inwarianty - plugin ElizaOS (cap wydatkow i ledger)

Warunki, ktore musza trzymac zawsze dla `sic_post_task`: cap nigdy nie jest under-countowany,
rezerwacja jest trwala, a uszkodzony ledger nie blokuje odczytu. Kazdy wiersz = nazwany test.

Sonda: `unit` (realny `SpendTracker` + pliki ledgera, mock tylko MCP callera) | `real-runtime`
(prawdziwy `sic-escrow-mcp` po stdio). Expected: konkretna obserwacja.

Uruchomienie (glob `npm test` obejmuje tylko `test/*.test.ts`, wiec inwarianty maja wlasna komende):

```
npx tsx --test "test/invariants/*.test.ts"
```

| ID | Warunek | Sonda | Expected | Status |
|----|---------|-------|----------|--------|
| I1 | `isError` po wywolaniu nie zwalnia rezerwacji (serwer mogl wyslac tx) | unit | 5 x 5 USDC z `isError` -> tylko 2 przechodza, `total` 10, po restarcie 10; **ledger: dwie linie `unknown`, zero `settle`/`release`**; linia `unknown` daje sie zrekoncyliowac na `release` (total 5, ledger czytelny); `isError` z `taskId` -> tekst niesie `reservation <id>, taskId`. `spend.invariants.test.ts` | green (red na base_sha) |
| I2 | Dry-run to jedyny dowiedziony brak wysylki: rezerwacja wraca | unit | po czystym dry-runie `total` 0, kolejny realny post przechodzi; `dryRun:true` + `isError` -> rezerwacja zostaje (`total` 5, ledger `unknown`: `isError` ma pierwszenstwo). `spend.invariants.test.ts` | green |
| I3 | Wyjatek transportowy po wywolaniu nie zwalnia rezerwacji | unit | `total` 5 po bledzie, retry ponad cap odrzucony. `spend.invariants.test.ts` | green |
| I4 | Rezerwacja bez wyniku przezywa crash procesu | unit | nowy tracker na ledgerze widzi 5. `spend.invariants.test.ts` | green |
| I5 | Wspolbieznosc (TOCTOU): dwa trackery na jednym ledgerze | unit | 6 x 5 USDC na cap 10 -> 2 przechodza, `total` 10. `spend.invariants.test.ts` | green |
| I6 | Nieczytelny ledger nie blokuje read-only | unit | `degraded=true`, zapis odrzucony przed callerem, `sic_config` przechodzi. `spend.invariants.test.ts` | green |
| I7 | Per-task cap dziala przed callerem | unit | 6 USDC przy limicie 5 -> blad, 0 wywolan. `spend.invariants.test.ts` | green |
| I8 | `settle()` po udanej tx nie zamienia sukcesu w porazke bez taskId | unit | straznik: `isError=false`, taskId, `WARNING`, `total` zostaje; akcja: `success=true` z taskId. `settle.invariants.test.ts` | green (red na base_sha) |
| I9 | `isError` z realnego serwera MCP nie zwalnia rezerwacji | real-runtime | prawdziwy `sic-escrow-mcp` po stdio: `isError` -> `total` 1 USDC, po restarcie 1; **ledger: `unknown`, nigdy `settle`/`release`**; tekst NOTE niesie reservation id. `real-runtime.invariants.test.ts` | green (red na base_sha) |
| I10 | Negatywna kontrola: buggy fake lamie asercje I1 | unit | regula `release` **i** regula `settle` na `isError` daja predykat I1 = false, regula z kodu = true. `spend.invariants.test.ts` | green (red na base_sha) |
| I11 | Po crashu holdera lock jest przejmowany od razu i usuwany | unit | martwy pid w locku (swiezy mtime) -> `reserve` przechodzi **w < 100 ms** (prog szybkiej sciezki), plik locka znika. `spend.invariants.test.ts` | green (red na base_sha) |
| I12 | Zywy holder blokuje rezerwacje do zwolnienia locka | unit | lock z zywym pidem -> `reserve` czeka; po usunieciu locka konczy i nie zostawia pliku. `spend.invariants.test.ts` | green |
| I13 | Zywy holder starszy niz prog starosci nie traci locka | unit | zywy pid + `ts` 120 s wstecz -> `reserve` czeka, plik locka zostaje; po usunieciu konczy. `spend.invariants.test.ts` | green (red na base_sha) |
| I14 | Restore po pomylonym rename nie nadpisuje swiezego locka | unit | zajeta sciezka -> `restoreMovedLock` false, swiezy token zostaje. `spend.invariants.test.ts` | green |
| I15 | Release zwalnia tylko wlasny lock (token) | unit | obcy token -> lock zostaje; wlasny -> znika; lock bez czytelnego ownera -> przywrocony, nie usuniety. `spend.invariants.test.ts` | green |
| I16 | Legacy lock (sama linia pid) czytany jako pid + mtime | unit | `owner.pid`, token `legacy-<pid>`, `ts` = mtime pliku; acquire: martwy pid -> **< 100 ms**, zywy -> czeka. `spend.invariants.test.ts` | green |
| I17 | Release nieudowalnego locka robi rename + restore (licznik patchowanego `renameSync` > 0) | unit | nieczytelny owner -> rename, weryfikacja, restore: lock wraca z ta sama trescia, brak tombstone. `spend.invariants.test.ts` | green |
| I17b | Swiezy lock w oknie rename nie jest nadpisany, a przeniesiony lock nie ginie | unit | po rename pojawia sie swiezy lock -> restore go nie nadpisuje; przeniesiony lock lezy w tombstone (nie usuniety). `spend.invariants.test.ts` | green |
| I18 | Base mainnet gate obejmuje write tools i domyka sie przy bledzie | unit | chain 8453 bez `SIC_MAINNET=true` -> blad przed callerem (0 wywolan); z `SIC_MAINNET=true` -> przechodzi; read-only nie jest bramkowany; nieczytelny/niepoprawny chain id -> odmowa. `guards.invariants.test.ts` | green |
| I19 | 64-hex env value jest redagowana w kazdej formie | unit | wartosc sekretu z env (z/bez `0x`, upper) znika z tekstu wyniku i z bledu; dowolna 64-hex wartosc env redagowana; obcy 64-hex (nie z env) zostaje czytelny. `guards.invariants.test.ts` | green |

## Negatywne kontrole

Kazdy inwariant ma mutanta: buggy fake odtwarza blad, ktory inwariant ma lapac, a test dowodzi, ze
asercja inwariantu na nim failuje. Mutant, ktory nadal przechodzi, znaczy, ze inwariant nic nie bada.
Zakres: I1-I9, I11-I12 i I18-I19 maja mutanta w tabeli nizej; I10 jest sama kontrola negatywna;
I13-I15 pokrywaja mutanty semantyczne w `local/tools/quality/mutate.py`, a I16/I17 sa probami
zachowania (legacy lock, restore) bez mutanta w tej tabeli.
Typ: `real` = wadliwa decyzja podstawiona w realny `SpendTracker`/ledger (mutacja zachowania, nie obiektu);
`fake` = recznie pisany stub, jawnie udawany fragment implementacji.

| ID | Inwariant | Mutant | Typ | Plik |
|----|-----------|--------|-----|------|
| N1 | I1 | regula `release` oraz regula `settle` na `isError` (obie na realnej rezerwacji i ledgerze) | real | `spend.invariants.test.ts` (I10) |
| N2 | I2 | dry-run -> `settle` | real | `spend.invariants.test.ts` |
| N3 | I3 | `release` zamiast `unknown` po bledzie | real | `spend.invariants.test.ts` |
| N4 | I4 | rezerwacja tylko w pamieci (bez zapisu do ledgera) | fake | `spend.invariants.test.ts` |
| N5 | I5 | tracker bez locka (check-then-act) | fake | `spend.invariants.test.ts` |
| N6 | I6 | fail-open: nieczytelny ledger = 0, zapis przechodzi | fake | `spend.invariants.test.ts` |
| N7 | I7 | pominiecie capa per-task (caller wolany bez straznika) | fake | `spend.invariants.test.ts` |
| N8 | I8 | settle rzuca zamiast ostrzegac | fake | `spend.invariants.test.ts` |
| N9 | I9 | regula `release` i regula `settle` na realnym `isError` z serwera | real | `real-runtime.invariants.test.ts` |
| N10 | I11 | lock, ktory nie jest konsumowany, zostaje | fake | `spend.invariants.test.ts` (N10) |
| N11 | I12 | rezerwacja bez sprawdzania locka nie czeka | fake | `spend.invariants.test.ts` (N11) |
| N12 | I18 | sciezka bez mainnet gate wysyla write na 8453 | fake | `guards.invariants.test.ts` |
| N13 | I19 | realna redakcja z env bez sekretu przepuszcza klucz | real | `guards.invariants.test.ts` |

## Real-runtime: co I9 dowodzi, a czego nie

I9 uruchamia prawdziwy `sic-escrow-mcp` po stdio, ale z pustym RPC configiem: serwer zwraca
`isError` **przed** wyslaniem tx. `isError` po realnej wysylce (receipt timeout, brak eventu) wymaga
lancucha (anvil + klucz z funduszami), ktorego ten zestaw swiadomie nie stawia - zamiast tego
jednostkowa sonda `SENT_THEN_ISERROR` w I1/I10 odtwarza ten wynik, a I9 pinuje, ze realny `isError`
trafia do ledgera jako `unknown` (nie `settle`/`release`) i ze operator dostaje reservation id.

## Dowody mutacji

Dwie mutacje realnego kodu, kazda zabita przez I1/I9/I10 (wynik: 36 pass, 3 fail):

1. `src/guards/limits.ts`: `if (result.isError) return "unknown";` -> `return "settle";`
2. `src/guards/spend.ts`: `unknown: () => finish("unknown")` -> `finish("settle")`

Komenda: podmiana linii w kopii pliku, `npx tsx --test "test/invariants/*.test.ts"`, przywrocenie
oryginalu. Pelny zapis w `work/handoffs/0029-qc-invariants-proof.md`.

## Marginesy czasowe

Prog szybkiej sciezki to 100 ms (I11, I16b). Lokalnie I11 zajmuje ~50-60 ms (dwa fsync na Windows),
wiec na obciazonym CI margines jest maly i test moze okazac sie flaky. Prog jest wymogiem zadania;
jesli flake wystapi, podniesc go swiadomie (osobne zadanie), nie ukrywac retry.

## Reconcile unknown

`unknown` (timeout, blad transportu, `isError` po wyslaniu) jest fail-closed z zalozenia: kwota zostaje
w limicie i **nie** jest zwalniana ani wygaszana automatycznie. Auto-expiry zamienilby niepewna
wysylke w podwojny wydatek - gorszy niz chwilowo nizszy cap.

Sciezka operatora (reczna, audytowana):
1. Sprawdz, ze tx nie istnieje: `taskId` (wynoszony w wyniku i w odpowiedzi serwera, gdy znany) albo
   saldo/allowance portfela na lancuchu.
2. Zatrzymaj pisarzy, zrob kopie ledgera.
3. Linia tylko `reserve` (crash bez wyniku): dopisz `{"kind":"release","id":<id>,"amount":<amount>}`
   z tym samym `id` i kwota.
4. Linia `unknown`: zmien jej `kind` na `release` (zostaw `ts`/`id`/`amount`, dopisz pola
   `reconciled` z powodem i `taskId`). **Nie** dopisuj drugiego wpisu dla tego `id` - loader odrzuci
   niezgodna rezerwacje i caly ledger stanie sie nieczytelny.
5. Nigdy nie usuwaj realnych wydatkow; korekta po potwierdzonej wysylce wymaga dowodu z lancucha.
6. Plugin nie ma jeszcze komendy reconcile - to celowo krok czlowieka; narzedzie to follow-up.

## Accepted risks (review 0026)

Niskie uwagi, ktorych nie naprawiamy teraz - z powodem, nie po cichu:

- **Recykling PID** (`processAlive`): zywy, ale pod innym procesem pid jest nadal "zywy", wiec czekamy
  do timeoutu (`SIC_LOCK_TIMEOUT_MS`, domyslnie 35 s) i fail-closed z komunikatem (zywy holder: "stop it: the lock is
  taken over automatically as soon as the process is gone"; nieczytelny lock: "remove the lock file" dopiero po
  udowodnieniu, ze nikt go nie trzyma). To swiadomy
  trade-off: wiek nigdy nie przejmuje locka zywemu holderowi (I13).
- **Zombie / inna przestrzen pid** (POSIX): zombie odpowiada na `kill(pid,0)` -> falszywy "zywy"
  (timeout 35 s czekania); proces z innego namespace -> falszywy "martwy" -> przejecie. Wystepuje tylko przy
  wspolnym ledgerze miedzy namespace'ami; Node nie ma przenosnego API na pelniejszy test zywotnosci.
- **Okno pustego locka**: A tworzy pusty lock (`open wx`) i wisi > 30 s przed zapisem ownera, B
  przejmuje przez fallback mtime, A wznawia - dwie sekcje. Mikroskopijne okno; fallback jest potrzebny,
  zeby crash przed zapisem ownera nie zaklinowal ledgera na zawsze.
- **Hard-link**: `restoreMovedLock` zaklada wsparcie `link()` (NTFS/POSIX). Na FS bez linkow restore
  zwraca false - kierunek bezpieczny (nigdy nie nadpisze), ale przeniesiony lock zostaje porzucony.
  Nie testowane na takim FS.
- **Resztkowe okno w release**: `releaseFileLock` sprawdza ownera przed rename (I17), ale lock
  podmieniony dokladnie miedzy odczytem a rename nadal moze trafic do tombstone, a restore moze
  przegrac z nowym lockiem. Okno to mikrosekundy i wymaga przejecia dokladnie wtedy; pelne domkniecie
  wymagaloby inode/fd (follow-up). I17b pinuje, ze w tym oknie swiezy lock nie jest nadpisany,
  a przeniesiony lock nie ginie.

## Zasady

- Nowy inwariant przy kazdym znalezisku adversarialnym lub surviving mutancie.
- Status `red` przed fixem, `green` po; dowod = komenda + wynik w handoffie.
- Inwariant bez testu nie istnieje. `green` bez uruchomienia = klamstwo.
- Inwariant ma asertowac rozroznialny skutek (ledger, tekst, licznik), nie wspolny `total`:
  `settle` i `unknown` obie zwiekszaja `total`.

## Uwagi

- I11/I12 domykaja stale-lock recovery race (review-0017:64-65): martwy pid = natychmiastowe przejecie
  przez atomowy `rename` + weryfikacja ownera; oczekiwanie na zywego/nieczytelnego holdera ogranicza
  timeout (`SIC_LOCK_TIMEOUT_MS`, domyslnie 35 s), zeby recovery nie bylo martwa galezia. Wersja miedzyprocesowa (2 realne procesy + zabity holder): `test/lock.test.ts`.
- I13-I16 domykaja review 0025: zywy holder nie jest przejmowany po wieku (tylko martwy pid albo
  nieczytelny lock z fallbackiem mtime), restore po rename uzywa `link` (nigdy nie nadpisuje),
  release najpierw rename'uje lock i weryfikuje token na prywatnej nazwie (bez TOCTOU), legacy lock ma test.
  Odpowiadajace mutanty semantyczne (`takeover-live-holder`, `restore-overwrites-fresh`,
  `release-foreign`) sa w `local/tools/quality/mutate.py` i kazdy jest killed.
- I18/I19 domykaja luki z audytu F-0075: mainnet gate i granica redakcji 64-hex nie mialy zadnego
  inwariantu (bylo tylko `guards.test.ts` poza tym zestawem).
- I1/I8/I9/I10 byly `red` na `base_sha` f1fefb2 (dowod w `work/handoffs/0021-qc-elizaos-invariants.md`).
- Fix S1: `isError` = `unknown()` (kwota zostaje w limicie); `release()` tylko przy jawnym dry-runie.
- Fix S3: blad zapisu ledgera po udanej tx dopisuje ostrzezenie do wyniku, nie rzuca.
- `unknown` zostawia rezerwacje w limicie do recznej korekty (patrz "Reconcile unknown").

<!-- claim: S1-isError-keeps-reservation -->
<!-- claim: S3-settle-warns -->
