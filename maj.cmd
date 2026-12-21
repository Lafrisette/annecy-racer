@echo off
rem Met a jour le jeu depuis GitHub, puis l'ouvre.
cd /d "%~dp0"
git pull --ff-only || (echo. & echo Echec de la mise a jour. & pause & exit /b 1)
start "" "dist\annecy-racer.html"
