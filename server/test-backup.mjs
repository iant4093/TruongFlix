// Portable desktop snapshot. Its original Windows volume is not mounted.
import { DatabaseSync } from 'node:sqlite';
import { pbkdf2Sync } from 'node:crypto';

export function desktopExport(file) {
  const db = new DatabaseSync(file);
  const salt = Buffer.alloc(16, 7);
  const pin = ['pbkdf2', 150000, salt.toString('base64'), pbkdf2Sync('0123', salt, 150000, 32, 'sha256').toString('base64')].join('$');
  db.exec(String.raw`
    CREATE TABLE settings(key TEXT, value TEXT);
    INSERT INTO settings VALUES('tmdb_api_key','fixture-private-key');
    CREATE TABLE profiles(id, name, role, maturity, pin, daily_limit, download_mask, video_access);
    INSERT INTO profiles VALUES(7,'Owner','admin','all','',0,7,NULL),(2,'Family','user','all','',30,0,NULL);
    CREATE TABLE movies(id,file_path,file_size,tmdb_id);
    INSERT INTO movies VALUES(90,'D:\Films\Café.mp4',4,501),(91,'D:\Films\Changed.mp4',4,502),
      (92,'D:\East\Twin.mp4',4,503),(93,'D:\West\Twin.mp4',4,504);
    CREATE TABLE tv_series(id,tmdb_id);
    INSERT INTO tv_series VALUES(33,801);
    CREATE TABLE episodes(id,file_path,file_size,series_id,season_number,episode_number);
    INSERT INTO episodes VALUES(77,'D:\Shows\Orbit S01E01.mkv',4,33,1,1);
    CREATE TABLE profile_state(profile_id,media_type,media_id,progress_seconds,duration_seconds,watched,my_list,last_watched_at);
    INSERT INTO profile_state VALUES (7,'movie',90,48,120,0,1,'2026-10-01 11:30:15.123'),
      (7,'episode',77,0,120,1,0,'2026-10-02 11:30:15.234'), (7,'tv',33,0,0,0,1,NULL),
      (7,'movie',91,90,220,0,1,NULL), (7,'movie',92,50,130,0,1,NULL);
    CREATE TABLE watch_log(profile_id,media_type,media_id,day,seconds,title,series_id,series_title,genres,season_number,episode_number,poster,hidden);
    INSERT INTO watch_log VALUES(7,'movie',90,'2026-10-01',45,'Café',NULL,NULL,'[]',NULL,NULL,NULL,0),
      (7,'episode',77,'2026-10-02',10,'Test',33,'Orbit','[]',1,1,NULL,1);
    CREATE TABLE user_collections(id,profile_id,version,shared,data);
    INSERT INTO user_collections VALUES(11,7,1,0,'{"name":"Sunday","description":"","members":["movie:501","tv:801","movie-92"]}');
    CREATE TABLE profile_sync(profile_id,data);
    INSERT INTO profile_sync VALUES(7,'{"speed":1.25,"queue":["movie-90","episode-77","movie-91"]}');
    CREATE TABLE music_tracks(id,file_path,file_size,artist_id,album_id,title,duration,genre);
    INSERT INTO music_tracks VALUES(21,'D:\Music\Radio.mp3',4,11,19,'Radio',180,'Pop');
    CREATE TABLE music_artists(id,name);
    INSERT INTO music_artists VALUES(11,'Singer');
    CREATE TABLE music_albums(id,artist_id,title);
    INSERT INTO music_albums VALUES(19,11,'Album');
    CREATE TABLE music_plays(profile_id,track_id,played_at,seconds);
    INSERT INTO music_plays VALUES(7,21,1720000000000,64),(7,21,1720000800000,65);
    CREATE TABLE music_pins(profile_id,kind,item_id,pinned_at);
    INSERT INTO music_pins VALUES(7,'playlist',8,1720000000000);
    CREATE TABLE music_favourites(profile_id,track_id);
    INSERT INTO music_favourites VALUES(7,21);
    CREATE TABLE music_playlists(id,profile_id,name,updated_at);
    INSERT INTO music_playlists VALUES(8,7,'Station',1000000);
    CREATE TABLE music_playlist_tracks(playlist_id,track_id,position);
    INSERT INTO music_playlist_tracks VALUES(8,21,1);
  `);
  db.prepare('UPDATE profiles SET pin=? WHERE id=7').run(pin);
  db.prepare("INSERT INTO settings VALUES('media_directories',?)").run(JSON.stringify(['D:\\Films','D:\\Shows','D:\\East','D:\\West']));
  db.prepare("INSERT INTO settings VALUES('music_directories',?)").run(JSON.stringify(['D:\\Music']));
  return db;
}
