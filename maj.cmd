@echo off
rem Met a jour le jeu depuis GitHub, puis l'ouvre.
cd /d "%~dp0"
rem Les fichiers du jeu ne se modifient pas a la main : on met de cote toute
rem modification locale (recuperable avec "git stash pop") avant de mettre a jour.
git stash push -q -m "maj auto" >nul 2>&1
git pull --ff-only || (echo. & echo Echec de la mise a jour. & pause & exit /b 1)
start "" "dist\annecy-racer.html"
