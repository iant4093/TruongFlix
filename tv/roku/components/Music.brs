' The desktop host owns the library, private playlists, favourites and listening history.
' A track URL is requested only on Play, scoped to this viewer's server session.
sub initMusic()
    initSongTools()
    m.song = m.top.findNode("song")
    m.audio = m.top.findNode("audio")
    m.audio.observeField("state", "audioState")
    m.audio.observeField("position", "audioPosition")
    m.songBar = m.top.findNode("songBar")
    m.songTime = m.top.findNode("songTime")
    m.songState = m.top.findNode("songState")
    m.music = invalid
end sub

sub clearMusic()
    if m.music = invalid then return
    clearLyrics()
    m.audioSleep = invalid
    m.settings.visible = false
    m.song.visible = false
    m.audio.control = "stop"
    m.audio.content = invalid
    m.top.findNode("cover").uri = ""
    m.music = invalid
    m.trackMap = invalid
    m.queue = invalid
    m.entries = invalid
    m.track = invalid
end sub

sub loadMusic(data as object)
    if m.music = invalid then m.section = 0
    m.music = data
    m.trackMap = {}
    for each track in data.tracks
        m.trackMap[track.id.toStr()] = track
    end for
    musicHome()
end sub

sub musicHome()
    m.status.text = ""
    labels = ["All songs", "Favourites", "Albums", "Artists", "Playlists", "Search songs", "Listen Now", "Manage playlists"]
    if m.profile.maturity = "all" then labels.push("Discover music")
    rows("Music", labels, "music")
    if m.music.tracks.count() = 0 then m.status.text = "No songs yet. Add a music folder on your server."
    m.list.jumpToItem = m.section
end sub

' Keep node allocation bounded for large libraries, even when browsing every song.
sub musicList(stage as string, cursor as integer)
    if stage = "songs"
        m.entries = m.queue
        heading = m.queueTitle
    else
        m.entries = m.music[stage]
        heading = ucase(left(stage, 1)) + mid(stage, 2)
    end if
    count = m.entries.count()
    if count = 0
        m.status.text = "No " + stage + " found."
        return
    end if
    m.offset = int(cursor / 80) * 80
    labels = []
    if m.offset > 0 then labels.push("Previous page")
    for i = m.offset to m.offset + 79
        if i >= count then exit for
        entry = m.entries[i]
        if stage = "songs" or stage = "albums"
            label = entry.title + "    ·    " + entry.artist
            if entry.favourite = true then label += "    ·    Favourite"
        else
            label = entry.name
        end if
        labels.push(label)
    end for
    if m.offset + 80 < count then labels.push("Next page")
    rows(heading, labels, stage)
    index = cursor - m.offset
    if m.offset > 0 then index += 1
    m.list.jumpToItem = index
    what = stage
    if count = 1 then what = left(stage,len(stage)-1)
    m.status.text = count.toStr() + " " + what
    if stage <> "artists" then m.status.text += "    ·    ✱   Options"
    if count > 80 then m.status.text += "    ·    Rewind / Fast Forward for pages"
end sub

sub selectSongs(group as string, value as dynamic)
    queue = []
    title = group
    if group = "albums" or group = "playlists"
        if group = "albums" then title = value.title else title = value.name
        for each id in value.trackIds
            track = m.trackMap[id.toStr()]
            if track <> invalid then queue.push(track)
        end for
    else if group = "All songs"
        queue.append(m.music.tracks)
    else
        if group = "artists" then title = value.name
        if group = "Search" then title = value
        for each track in m.music.tracks
            if group = "artists"
                if track.artistId = value.id or track.albumArtistId = value.id then queue.push(track)
            else if group = "Search"
                if instr(1, lcase(track.title + " " + track.artist + " " + track.album), lcase(value)) > 0 then queue.push(track)
            else if track.favourite
                queue.push(track)
            end if
        end for
    end if
    if queue.count() = 0
        m.status.text = "No songs found."
        return
    end if
    m.queueTitle = title
    m.queue = queue
    m.from = m.stage
    musicList("songs", 0)
end sub

sub musicChoice(index as integer)
    if m.stage = "music"
        m.section = index
        if index = 0
            selectSongs("All songs", invalid)
        else if index = 1
            selectSongs("Favourites", invalid)
        else if index = 5
            keyboard("Search songs, artists and albums", "songSearch")
        else if index >= 6
            openMenus({view:["music.listen","music.playlists","music.store"][index-6]},"music")
        else
            musicList(["albums", "artists", "playlists"][index - 2], 0)
        end if
        return
    end if
    if m.offset > 0 then index -= 1
    if index < 0
        musicList(m.stage, m.offset - 80)
    else if index = 80
        musicList(m.stage, m.offset + 80)
    else if m.stage = "songs"
        playSong(m.offset + index)
    else
        m.groupIndex = m.offset + index
        selectSongs(m.stage, m.entries[m.groupIndex])
    end if
end sub

function musicKey(key as string) as boolean
    if key = "back"
        if m.stage = "music"
            clearMusic()
            showLibrary()
            m.tab = 7
            focusTabs(true)
        else if m.stage = "songs" and m.from <> "music"
            musicList(m.from, m.groupIndex)
        else
            musicHome()
        end if
    else if key = "options" and m.stage <> "music" and m.stage <> "artists"
        index = m.list.itemFocused
        if m.offset > 0 then index -= 1
        if index < 0 or index >= 80 or m.offset+index >= m.entries.count() then return true
        views = {songs:"music.song",albums:"music.album",playlists:"music.playlist"}
        openMenus({view:views[m.stage],id:m.entries[m.offset+index].id},"music")
    else if key = "play" and m.stage = "songs"
        musicChoice(m.list.itemFocused)
    else if key = "fastforward" and m.stage <> "music"
        if m.offset + 80 < m.entries.count() then musicList(m.stage, m.offset + 80)
    else if key = "rewind" and m.stage <> "music"
        if m.offset > 0 then musicList(m.stage, m.offset - 80)
    else
        return false
    end if
    return true
end function

sub playSong(index as integer)
    m.songIndex = index
    m.track = m.queue[index]
    request("music/stream", {profile: m.profile.id, key: m.key, id: m.track.id, codecs: ["mp3", "flac", "aac"]})
end sub

sub startSong(data as object)
    m.list.visible = false
    m.heading.visible = false
    m.song.visible = true
    m.top.findNode("songLabels").visible = true
    m.top.setFocus(true)
    updateTrackCount()
    m.top.findNode("songTitle").text = m.track.title
    m.top.findNode("artist").text = m.track.artist
    m.top.findNode("album").text = m.track.album
    m.top.findNode("coverTitle").text = m.track.album
    art = ""
    if m.track.art <> invalid and m.track.art <> "" then art = m.host + "/music-art/" + m.track.art
    m.top.findNode("cover").uri = art
    m.songBar.width = 0
    m.songTime.text = ""
    m.songState.text = "Loading…"
    songHint()
    m.heard = 0
    m.previous = 0
    m.seekPoint = invalid
    m.counted = false
    m.reporting = false
    m.leaving = false
    m.threshold = m.track.duration * 0.5
    if m.threshold < 5 then m.threshold = 5
    if m.threshold > 30 then m.threshold = 30
    content = createObject("roSGNode", "ContentNode")
    content.title = m.track.title
    url = m.host + data.url
    content.streamFormat = "mp4"
    if not data.transcoded
        if m.track.codec = "mp3" or m.track.codec = "flac" then content.streamFormat = m.track.codec
        ' Some audio decoders need a filename even with the correct MIME type.
        ' /stream/<token>/file accepts a display name after the fixed route.
        if right(url, 5) = "/file"
            suffix = content.streamFormat
            if suffix = "mp4" then suffix = "m4a"
            url += "/song." + suffix
        end if
    end if
    content.url = url
    m.audio.content = content
    m.audio.control = "play"
end sub

sub audioPosition()
    if not m.song.visible or m.leaving then return
    seconds = m.audio.position
    if m.seekPoint <> invalid and m.audio.state = "paused" then return
    m.seekPoint = invalid
    delta = seconds - m.previous
    if delta > 0 and delta < 1.5 then m.heard += delta
    m.previous = seconds
    if not m.reporting and m.heard >= m.threshold and m.task = invalid
        m.reporting = true
        request("music/played", {profile: m.profile.id, key: m.key, id: m.track.id})
    end if
    showSongTime(seconds)
    updateLyrics(seconds)
    if m.audioSleep <> invalid and m.audioSleep.minutes > 0 and m.audioSleep.started.totalMilliseconds() >= m.audioSleep.minutes * 60000
        m.audioSleep = invalid
        if m.audio.state = "playing" then m.audio.control = "pause"
    end if
end sub

sub songHint()
    m.status.text = "OK   Play / Pause    ·    Left / Right   Seek    ·    Up   Lyrics    ·    Down   Options    ·    ✱   Favourite"
end sub

sub songSeek(seconds as float)
    if seconds < 0 then seconds = 0
    if m.track.duration > 0 and seconds > m.track.duration then seconds = m.track.duration
    m.seekPoint = seconds
    m.previous = seconds
    m.audio.autoPlayAfterSeek = (m.audio.state <> "paused")
    m.audio.seek = seconds
    showSongTime(seconds)
    updateLyrics(seconds)
end sub

sub showSongTime(seconds as float)
    total = m.track.duration
    if total <= 0 then total = m.audio.duration
    if total > 0
        if seconds > total then seconds = total
        m.songBar.width = int(1136 * seconds / total)
    end if
    m.songTime.text = clockText(seconds) + " / " + clockText(total)
end sub

sub audioState()
    if not m.song.visible or m.leaving then return
    state = m.audio.state
    if state = "finished"
        if m.audioSleep <> invalid and m.audioSleep.minutes = -1 then finishSong(-1) else finishSong(nextSong(true))
    else if state = "error"
        finishSong(-2)
    else
        label = "Loading…"
        if state = "playing" then label = "Playing"
        if state = "paused" then label = "Paused"
        if m.track.favourite then label += "    ·    Favourite"
        if m.audioSleep <> invalid then label += "    ·    Sleep timer on"
        m.songState.text = label
    end if
end sub

function audioKey(key as string) as boolean
    if m.leaving then return true
    if m.settings.visible
        if key <> "back" then return false
        if m.audioView = "audio"
            closeSongTools()
        else if m.audioView = "editQueue"
            openSongTools("queue",m.editIndex)
        else
            openSongTools()
        end if
        return true
    end if
    if m.lyrics.visible and lyricKey(key) then return true
    if key = "back"
        finishSong(-1)
    else if key = "play" or key = "OK"
        if m.audio.state = "paused" then m.audio.control = "resume" else m.audio.control = "pause"
    else if key = "left" or key = "right"
        seconds = m.audio.position
        if m.seekPoint <> invalid then seconds = m.seekPoint
        if key = "left" then seconds -= 10 else seconds += 10
        songSeek(seconds)
    else if key = "down"
        openSongTools()
    else if key = "up"
        requestLyrics()
    else if key = "fastforward"
        finishSong(nextSong(false))
    else if key = "rewind" or key = "replay"
        if m.songIndex > 0 then finishSong(m.songIndex - 1) else finishSong(0)
    else if key = "options" and m.task = invalid
        request("music/favourite", {profile: m.profile.id, key: m.key, id: m.track.id, value: not m.track.favourite})
    else
        return false
    end if
    return true
end function

' Stop immediately. Finish the play record in order, even if Back arrived during a save.
sub finishSong(index as integer)
    if m.leaving then return
    m.leaving = true
    closeSongTools()
    clearLyrics()
    if index < 0 or index >= m.queue.count() then m.audioSleep = invalid
    m.destination = index
    m.audio.control = "stop"
    m.songState.text = "Closing…"
    if m.task = invalid then leaveSong()
end sub

sub leaveSong()
    if m.counted
        m.counted = false
        request("music/listened", {profile: m.profile.id, key: m.key, id: m.track.id, seconds: int(m.heard)})
        return
    end if
    m.song.visible = false
    musicList("songs", m.songIndex)
    if m.destination >= 0 and m.destination < m.queue.count()
        playSong(m.destination)
    else if m.destination = -2
        m.status.text = "Couldn’t play this song. Try another track."
    end if
end sub

sub musicReply(r as object)
    if r.route = "music/stream"
        if r.ok
            startSong(r.data)
        else
            m.status.text = "Couldn’t open this song. Check the server and try again."
        end if
        return
    end if
    if r.route = "music/played"
        m.counted = r.ok
    else if r.route = "music/playlists/add"
        m.songState.text = "Couldn’t update this playlist."
        if r.ok
            for each list in m.music.playlists
                if list.id = m.playlistTarget then list.trackIds = r.data.trackIds
            end for
            m.songState.text = "Added to playlist"
        end if
    else if r.route = "music/favourite"
        if r.ok
            m.track.favourite = not m.track.favourite
            audioState()
        else
            m.songState.text = "Couldn’t save this favourite."
        end if
    end if
    if m.leaving and m.task = invalid then leaveSong()
end sub
