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
| I1 | `isError` po wywolaniu nie zwalnia rezerwacji (serwer mogl wyslac tx) | unit | 5 x 5 USDC z `isError` -> tylko 2 przechodza, `total` 10, po restarcie 10; `isError` z `taskId` -> tekst niesie `reservation <id>, taskId`. `spend.invariants.test.ts` | green (red na base_sha) |
| I2 | Dry-run to jedyny dowiedziony brak wysylki: rezerwacja wraca | unit | po dry-runie `total` 0, kolejny realny post przechodzi; `dryRun:true` + `isError` -> 0 (dry-run ma pierwszenstwo). `spend.invariants.test.ts` | green |
| I3 | Wyjatek transportowy po wywolaniu nie zwalnia rezerwacji | unit | `total` 5 po bledzie, retry ponad cap odrzucony. `spend.invariants.test.ts` | green |
| I4 | Rezerwacja bez wyniku przezywa crash procesu | unit | nowy tracker na ledgerze widzi 5. `spend.invariants.test.ts` | green |
| I5 | Wspolbieznosc (TOCTOU): dwa trackery na jednym ledgerze | unit | 6 x 5 USDC na cap 10 -> 2 przechodza, `total` 10. `spend.invariants.test.ts` | green |
| I6 | Nieczytelny ledger nie blokuje read-only | unit | `degraded=true`, zapis odrzucony przed callerem, `sic_config` przechodzi. `spend.invariants.test.ts` | green |
| I7 | Per-task cap dziala przed callerem | unit | 6 USDC przy limicie 5 -> blad, 0 wywolan. `spend.invariants.test.ts` | green |
| I8 | `settle()` po udanej tx nie zamienia sukcesu w porazke bez taskId | unit | straznik: `isError=false`, taskId, `WARNING`, `total` zostaje; akcja: `success=true` z taskId. `settle.invariants.test.ts` | green (red na base_sha) |
| I9 | `isError` z realnego serwera MCP nie zwalnia rezerwacji | real-runtime | prawdziwy `sic-escrow-mcp` po stdio: `isError` -> `total` 1 USDC, po restarcie 1. `real-runtime.invariants.test.ts` | green (red na base_sha) |
| I10 | Negatywna kontrola: buggy fake lamie asercje I1 | unit | regula `release` na `isError` daje predykat I1 = false, regula z kodu = true. `spend.invariants.test.ts` | green (red na base_sha) |
| I11 | Po crashu holdera lock jest przejmowany od razu i usuwany | unit | martwy pid w locku (swiezy mtime) -> `reserve` przechodzi bez czekania na 30 s starosc, plik locka znika. `spend.invariants.test.ts` | green (red na base_sha) |
| I12 | Zywy holder blokuje rezerwacje do zwolnienia locka | unit | lock z zywym pidem -> `reserve` czeka; po usunieciu locka konczy i nie zostawia pliku. `spend.invariants.test.ts` | green |
| I13 | Zywy holder starszy niz prog starosci nie traci locka | unit | zywy pid + `ts` 120 s wstecz -> `reserve` czeka, plik locka zostaje; po usunieciu konczy. `spend.invariants.test.ts` | green (red na base_sha) |
| I14 | Restore po pomylonym rename nie nadpisuje swiezego locka | unit | zajeta sciezka -> `restoreMovedLock` false, swiezy token zostaje. `spend.invariants.test.ts` | green |
| I15 | Release zwalnia tylko wlasny lock (token) | unit | obcy token -> lock zostaje; wlasny -> znika; lock bez czytelnego ownera -> przywrocony, nie usuniety. `spend.invariants.test.ts` | green |
| I16 | Legacy lock (sama linia pid) czytany jako pid + mtime | unit | `owner.pid`, token `legacy-<pid>`, `ts` = mtime pliku; acquire: martwy pid -> natychmiast, zywy -> czeka. `spend.invariants.test.ts` | green |
| I17 | Release cudzego locka nigdy go nie przenosi (brak utraty locka) | unit | obcy token + rename w oknie -> obcy lock zostaje na sciezce, brak tombstone. `spend.invariants.test.ts` | green |

## Negatywne kontrole

Kazdy inwariant ma mutanta: buggy fake odtwarza blad, ktory inwariant ma lapac, a test dowodzi, ze
asercja inwariantu na nim failuje. Mutant, ktory nadal przechodzi, znaczy, ze inwariant nic nie bada.

| ID | Inwariant | Mutant | Plik |
|----|-----------|--------|------|
| N1 | I1 | regula `release` na `isError` | `spend.invariants.test.ts` (I10) |
| N2 | I2 | dry-run -> `settle` | `spend.invariants.test.ts` |
| N3 | I3 | `release` zamiast `unknown` po bledzie | `spend.invariants.test.ts` |
| N4 | I4 | rezerwacja tylko w pamieci (bez zapisu do ledgera) | `spend.invariants.test.ts` |
| N5 | I5 | tracker bez locka (check-then-act) | `spend.invariants.test.ts` |
| N6 | I6 | fail-open: nieczytelny ledger = 0, zapis przechodzi | `spend.invariants.test.ts` |
| N7 | I7 | pominiecie capa per-task | `spend.invariants.test.ts` |
| N8 | I8 | settle rzuca zamiast ostrzegac | `spend.invariants.test.ts` |
| N9 | I9 | regula `release` na realnym `isError` z serwera | `real-runtime.invariants.test.ts` |
| N10 | I11 | lock, ktory nie jest konsumowany, zostaje | `spend.invariants.test.ts` (N10) |
| N11 | I12 | rezerwacja bez sprawdzania locka nie czeka | `spend.invariants.test.ts` (N11) |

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
  do timeoutu (35 s) i fail-closed z komunikatem ("stop it or remove the lock file"). To swiadomy
  trade-off: wiek nigdy nie przejmuje locka zywemu holderowi (I13).
- **Zombie / inna przestrzen pid** (POSIX): zombie odpowiada na `kill(pid,0)` -> falszywy "zywy"
  (35 s czekania); proces z innego namespace -> falszywy "martwy" -> przejecie. Wystepuje tylko przy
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
  wymagaloby inode/fd (follow-up).

## Zasady
- Nowy inwariant przy kazdym znalezisku adversarialnym lub surviving mutancie.
- Status `red` przed fixem, `green` po; dowod = komenda + wynik w handoffie.
- Inwariant bez testu nie istnieje. `green` bez uruchomienia = klamstwo.

## Uwagi
- I11/I12 domykaja stale-lock recovery race (review-0017:64-65): martwy pid = natychmiastowe przejecie
  przez atomowy `rename` + weryfikacja ownera, timeout (35 s) > starosc locka (30 s), zeby recovery
  nie bylo martwa galezia. Wersja miedzyprocesowa (2 realne procesy + zabity holder): `test/lock.test.ts`.
- I13-I16 domykaja review 0025: zywy holder nie jest przejmowany po wieku (tylko martwy pid albo
  nieczytelny lock z fallbackiem mtime), restore po rename uzywa `link` (nigdy nie nadpisuje),
  release najpierw rename'uje lock i weryfikuje token na prywatnej nazwie (bez TOCTOU), legacy lock ma test.
  Odpowiadajace mutanty semantyczne (`takeover-live-holder`, `restore-overwrites-fresh`,
  `release-foreign`) sa w `local/tools/quality/mutate.py` i kazdy jest killed.
- I1/I8/I9/I10 byly `red` na `base_sha` f1fefb2 (dowod w `work/handoffs/0021-qc-elizaos-invariants.md`).
- Fix S1: `isError` = `unknown()` (kwota zostaje w limicie); `release()` tylko przy jawnym dry-runie.
- Fix S3: blad zapisu ledgera po udanej tx dopisuje ostrzezenie do wyniku, nie rzuca.
- `unknown` zostawia rezerwacje w limicie do recznej korekty (patrz "Reconcile unknown").

<!-- claim: S1-isError-keeps-reservation -->
<!-- claim: S3-settle-warns -->
