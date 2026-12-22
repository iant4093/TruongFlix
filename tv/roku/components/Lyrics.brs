' Lyrics use their own task. A response from the previous song must not
' interrupt a play record, a favourite change, or the next track.
sub clearLyrics()
    if m.lyricRequest <> invalid
        m.lyricRequest.unobserveField("reply")
        m.lyricRequest.control = "stop"
        m.lyricRequest = invalid
    end if
    m.lyrics.visible = false
    m.lines = []
    m.lyricIndex = -1
    m.manualLyrics = false
end sub

sub requestLyrics()
    if m.lyricRequest <> invalid then return
    if m.lines.count() > 0
        showLyrics()
        return
    end if
    m.status.text = "Looking for lyrics…"
    task = createObject("roSGNode","Request")
    m.lyricRequest = task
    task.route = "tv"
    task.host = m.host
    task.token = m.token
    task.body = formatJson({profile:m.profile.id,key:m.key,intent:{view:"music.lyrics",id:m.track.id}})
    task.observeField("reply","receiveLyrics")
    task.control = "RUN"
end sub

sub receiveLyrics(event as object)
    if m.lyricRequest = invalid or not m.song.visible or m.leaving then return
    if not event.getRoSGNode().isSameNode(m.lyricRequest) then return
    m.lyricRequest = invalid
    r = event.getData()
    if not r.ok or r.data.lines = invalid or r.data.lines.count() = 0
        m.status.text = "No lyrics available for this song"
        if r.ok and r.data.message <> invalid then m.status.text = r.data.message
        return
    end if
    m.lines = r.data.lines
    m.lyricSync = r.data.synced
    if not m.settings.visible then showLyrics()
end sub

sub showLyrics()
    m.lyrics.visible = true
    m.manualLyrics = false
    m.lyricIndex = -1
    m.status.text = "Up / Down   Scroll     ·     Back   Return to song"
    if m.lyricSync then m.status.text += "     ·     OK   Play from this line"
    updateLyrics(m.audio.position)
end sub

sub updateLyrics(seconds as float)
    if not m.lyrics.visible or m.manualLyrics then return
    i = 0
    if m.lyricSync
        high = m.lines.count()-1
        while i < high
            center = int((i+high+1)/2)
            if m.lines[center].seconds <= seconds then i = center else high = center - 1
        end while
    end if
    if m.lyricIndex <> i then paintLyrics(i)
end sub

sub paintLyrics(i as integer)
    m.lyricIndex = i
    for j = 0 to 2
        text = ""
        index = i+j-1
        if index >= 0 and index < m.lines.count() then text = m.lines[index].text
        m.top.findNode("line"+j.toStr()).text = text
    end for
end sub

function lyricKey(key as string) as boolean
    if key = "back"
        m.lyrics.visible = false
        songHint()
    else if key = "down" or key = "up"
        m.manualLyrics = true
        i = m.lyricIndex
        if key = "up" then i -= 1 else i += 1
        if i >= 0 and i < m.lines.count() then paintLyrics(i)
    else if key = "OK" and m.lyricSync
        m.manualLyrics = false
        songSeek(m.lines[m.lyricIndex].seconds)
    else
        return false
    end if
    return true
end function
