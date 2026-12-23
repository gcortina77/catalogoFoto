@echo off
setlocal

rem Avvio del catalogo foto.
rem Uso:  Avvia.bat            -> porta 3020
rem       Avvia.bat 4000       -> porta 4000

set "BASE=%~dp0"
set "PORT=%~1"
if "%PORT%"=="" set "PORT=3020"

rem Database e miniature vivono in dati\, cosi' aggiornare la cartella app\
rem non li tocca.
set "CATALOGO_DB=%BASE%dati\catalogo.db"
set "CATALOGO_MINIATURE=%BASE%dati\miniature"
if not exist "%BASE%dati" mkdir "%BASE%dati"

if not exist "%BASE%runtime\node.exe" (
  echo.
  echo Manca il file runtime\node.exe: il pacchetto e' incompleto.
  echo Riestrarre l'archivio senza escludere nessuna cartella.
  echo.
  pause
  exit /b 1
)

echo Catalogo foto
echo Indirizzo: http://127.0.0.1:%PORT%
echo Database:  %CATALOGO_DB%
echo.
echo Chiudere questa finestra per fermare il programma.
echo.

rem Apre il browser dopo due secondi, quando il server e' pronto.
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start "" http://127.0.0.1:%PORT%"

"%BASE%runtime\node.exe" "%BASE%app\server.js"
set "USCITA=%ERRORLEVEL%"

if not "%USCITA%"=="0" (
  echo.
  echo Il programma si e' fermato con errore %USCITA%.
  echo Se la porta %PORT% e' gia' occupata, riprovare con:  Avvia.bat 4000
  echo.
  pause
)

endlocal
