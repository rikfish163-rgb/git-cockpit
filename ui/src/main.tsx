import { render } from 'preact';
import './styles.css';
import { observeThemeChanges } from './theme';
import { App } from './App';

observeThemeChanges();

const root = document.getElementById('root');
if (root) {
  render(<App />, root);
}
