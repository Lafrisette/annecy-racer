@echo off
rem Construit la carte d'Annecy puis le jeu (Windows). Necessite Node 18 ou plus recent.
cd /d "%~dp0"
node tools\build-map.js regions\annecy.json ign || goto :err
node tools\build-map.js regions\annecy.json pack || goto :err
node tools\inject.js annecy || goto :err
echo.
echo Termine : ouvre dist\annecy-racer.html dans ton navigateur.
start "" "dist\annecy-racer.html"
pause
exit /b 0
:err
echo.
echo Echec. Relance build.cmd : les tuiles deja recues sont gardees en cache.
pause
exit /b 1
