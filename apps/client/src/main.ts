import './style.css';
import { MenuApp } from './ui/MenuApp.js';

const app = document.getElementById('app');
if (!app) throw new Error('Missing #app mount point');
const menu = new MenuApp(app);
void menu.init();
